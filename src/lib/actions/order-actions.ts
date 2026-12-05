"use server";

import { withRLS } from "@/lib/db/rls";
import { orders, orderItems, products, cart, cartItems, addresses, coupons } from "@/lib/db/schema";
import { eq, and, inArray, desc, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { revalidatePath, updateTag } from "next/cache";
import { checkoutSchema } from "@/lib/validations";
import { sendOrderConfirmation } from "@/lib/resend";
import { computeShipping, computeTax } from "@/lib/pricing";
import { getPricingConfig } from "@/lib/pricing-config";
import { CACHE_TAGS } from "@/lib/cache-tags";
import { normalizeCartQuantities } from "@/lib/cart-validation";
import { validateCouponForOrder } from "@/lib/coupon-validation";

export type CheckoutError = {
  error: string;
  code: "INSUFFICIENT_STOCK" | "OUT_OF_STOCK" | "PRODUCT_NOT_FOUND" | "CART_EMPTY" | "VALIDATION_ERROR";
  details?: Record<string, string[]>;
};

export type CheckoutSuccess = {
  success: true;
  orderId: string;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TransactionClient = any;

function firstRow<T>(result: unknown): T | undefined {
  if (Array.isArray(result)) return result[0] as T;
  if (result && typeof result === "object" && "rows" in result) {
    const rows = (result as { rows?: unknown }).rows;
    if (Array.isArray(rows)) return rows[0] as T;
  }
  return undefined;
}

async function logInventoryConflict(
  tx: TransactionClient,
  params: {
    productId: string;
    productName: string;
    requestedQuantity: number;
    availableStock: number;
    userId: string;
  }
) {
  try {
    const { auditLogs } = await import("@/lib/db/schema");
    await tx.insert(auditLogs).values({
      userId: params.userId,
      action: "inventory_conflict",
      entity: "product",
      entityId: params.productId,
      metadata: {
        productName: params.productName,
        requestedQuantity: params.requestedQuantity,
        availableStock: params.availableStock,
        timestamp: new Date().toISOString(),
      },
    });
  } catch {
    console.error("[INVENTORY_CONFLICT]", JSON.stringify(params));
  }
}

export async function createOrder(formData: FormData): Promise<CheckoutSuccess | CheckoutError> {
  try {
    const { requireAuth } = await import("@/lib/auth");
    const user = await requireAuth();

    const raw = {
      shippingAddressId: formData.get("shippingAddressId") as string,
      billingAddressId: formData.get("billingAddressId") as string,
      notes: (formData.get("notes") as string) || undefined,
      couponCode: (formData.get("couponCode") as string) || undefined,
    };

    const parsed = checkoutSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        error: "Invalid checkout data",
        code: "VALIDATION_ERROR",
        details: parsed.error.flatten().fieldErrors,
      };
    }

    const orderId = uuidv4();
    const pricing = await getPricingConfig();

    await withRLS(user, async (tx) => {
      // Verify the supplied addresses actually belong to the authenticated user
      const addressIds = [
        parsed.data.shippingAddressId,
        parsed.data.billingAddressId,
      ];
      const ownedAddresses = await tx
        .select({ id: addresses.id })
        .from(addresses)
        .where(
          and(
            inArray(addresses.id, addressIds),
            eq(addresses.userId, user.id)
          )
        );
      if (ownedAddresses.length !== addressIds.length) {
        throw Object.assign(
          new Error("Invalid shipping or billing address"),
          { code: "VALIDATION_ERROR" }
        );
      }

      const [userCart] = await tx
        .select()
        .from(cart)
        .where(eq(cart.userId, user.id))
        .limit(1);

      if (!userCart) {
        throw Object.assign(new Error("Cart is empty"), { code: "CART_EMPTY" });
      }

      const items = await tx
        .select()
        .from(cartItems)
        .where(eq(cartItems.cartId, userCart.id));

      if (items.length === 0) {
        throw Object.assign(new Error("Cart is empty"), { code: "CART_EMPTY" });
      }

      // Re-validate quantities at checkout, even though the cart was validated
      // when it was synced. This also collapses any duplicate product lines.
      const safeItems = normalizeCartQuantities(
        items.map(({ productId, quantity }) => ({ productId, quantity }))
      );
      const productIds = safeItems.map((i) => i.productId);

      const lockedProducts = await tx
        .select()
        .from(products)
        .where(inArray(products.id, productIds));

      const productMap = new Map(lockedProducts.map((p) => [p.id, p]));

      let subtotal = 0;
      const unitPrices = new Map<string, number>();

      for (const item of safeItems) {
        const product = productMap.get(item.productId);
        if (!product) {
          throw Object.assign(
            new Error(`Product not found: ${item.productId}`),
            { code: "PRODUCT_NOT_FOUND" }
          );
        }
        if (product.stock < item.quantity) {
          await logInventoryConflict(tx, {
            productId: product.id,
            productName: product.name,
            requestedQuantity: item.quantity,
            availableStock: product.stock,
            userId: user.id,
          });

          if (product.stock === 0) {
            throw Object.assign(
              new Error(`Sorry, "${product.name}" has just sold out.`),
              { code: "OUT_OF_STOCK" }
            );
          }

          throw Object.assign(
            new Error(
              `Sorry, only ${product.stock} unit${product.stock === 1 ? "" : "s"} of "${product.name}" remain. You requested ${item.quantity}.`
            ),
            { code: "INSUFFICIENT_STOCK" }
          );
        }

        // Price must come from the locked server-side product row — never trust
        // the client-supplied price stored in the cart.
        const unitPrice = product.discountPrice
          ? Number(product.discountPrice)
          : Number(product.price);
        unitPrices.set(item.productId, unitPrice);
        subtotal += unitPrice * item.quantity;
      }

      for (const item of safeItems) {
        const product = productMap.get(item.productId)!;

        // The buyer does not own the product row, so the guarded decrement is
        // performed by a SECURITY DEFINER function rather than a direct UPDATE
        // (which row level security would reject).
        const stockResult = await tx.execute(
          sql`SELECT app.adjust_product_stock(${item.productId}::uuid, ${-item.quantity}::integer) AS adjusted`
        );
        const adjusted = firstRow<{ adjusted: boolean }>(stockResult)?.adjusted;

        if (!adjusted) {
          throw Object.assign(
            new Error(`Sorry, "${product.name}" has just sold out.`),
            { code: "INSUFFICIENT_STOCK" }
          );
        }
      }

      const shipping = computeShipping(subtotal, pricing.shipping);

      const couponCode = parsed.data.couponCode?.trim().toUpperCase();
      let discount = 0;
      if (couponCode) {
        // Lock the row so concurrent checkouts cannot both consume the same
        // single-use coupon.
        const [coupon] = await tx
          .select()
          .from(coupons)
          .where(eq(coupons.code, couponCode))
          .limit(1)
          .for("update");

        if (!coupon) {
          throw Object.assign(
            new Error(`Coupon "${couponCode}" is not valid.`),
            { code: "VALIDATION_ERROR" }
          );
        }

        discount = validateCouponForOrder(
          {
            type: coupon.type,
            value: coupon.value,
            maxDiscount: coupon.maxDiscount,
            minOrderAmount: coupon.minOrderAmount,
            usageLimit: coupon.usageLimit,
            usedCount: coupon.usedCount,
            expiresAt: coupon.expiresAt,
            isActive: coupon.isActive,
          },
          subtotal
        );

        const usageUpdate = await tx
          .update(coupons)
          .set({ usedCount: sql`coalesce(${coupons.usedCount}, 0) + 1` })
          .where(eq(coupons.id, coupon.id));

        if (usageUpdate.rowCount === 0) {
          throw Object.assign(new Error("Failed to apply coupon."), {
            code: "VALIDATION_ERROR",
          });
        }
      }

      const tax = computeTax(subtotal, shipping, discount, pricing.tax);
      const total = Math.max(0, subtotal + shipping + tax - discount);

      await tx.insert(orders).values({
        id: orderId,
        userId: user.id,
        status: "pending",
        total: total.toString(),
        subtotal: subtotal.toString(),
        shipping: shipping.toString(),
        tax: tax.toString(),
        discount: discount.toString(),
        couponCode,
        shippingAddressId: parsed.data.shippingAddressId,
        billingAddressId: parsed.data.billingAddressId,
        paymentStatus: "pending",
        notes: parsed.data.notes,
      });

      for (const item of safeItems) {
        const product = productMap.get(item.productId)!;
        await tx.insert(orderItems).values({
          id: uuidv4(),
          orderId,
          productId: item.productId,
          productName: product.name,
          productImage: product.images?.[0] || null,
          quantity: item.quantity,
          price: (unitPrices.get(item.productId) ?? Number(product.price)).toString(),
        });
      }

      await tx.delete(cartItems).where(eq(cartItems.cartId, userCart.id));

      return { subtotal, shipping, tax, total };
    });

    await sendOrderConfirmation(user.email, orderId);
    updateTag(CACHE_TAGS.products);
    updateTag(CACHE_TAGS.dashboard);

    return { success: true, orderId };
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (err.code === "CART_EMPTY" || err.code === "OUT_OF_STOCK" || err.code === "INSUFFICIENT_STOCK" || err.code === "PRODUCT_NOT_FOUND") {
      return { error: err.message!, code: err.code as CheckoutError["code"] };
    }
    console.error("[createOrder] Unexpected error:", error);
    return {
      error: "Failed to create order. Please try again.",
      code: "VALIDATION_ERROR",
    };
  }
}

export async function createCheckoutAddress(
  data: {
    fullName: string;
    phone: string;
    street: string;
    city: string;
    state: string;
    country: string;
    zipCode?: string;
    type?: "shipping" | "billing" | "both";
  }
): Promise<{ id: string } | { error: string }> {
  try {
    const { requireAuth } = await import("@/lib/auth");
    const user = await requireAuth();

    return await withRLS(user, async (tx) => {
      const [existing] = await tx
        .select()
        .from(addresses)
        .where(
          and(
            eq(addresses.userId, user.id),
            eq(addresses.street, data.street),
            eq(addresses.city, data.city)
          )
        )
        .limit(1);

      if (existing) return { id: existing.id };

      const id = uuidv4();
      await tx.insert(addresses).values({
        id,
        userId: user.id,
        fullName: data.fullName,
        phone: data.phone,
        street: data.street,
        city: data.city,
        state: data.state,
        country: data.country,
        zipCode: data.zipCode,
        type: data.type || "both",
        isDefault: false,
      });

      return { id };
    });
  } catch (error) {
    console.error("[createCheckoutAddress] failed:", error);
    return { error: "Failed to save address. Please try again." };
  }
}

export async function getOrders() {
  try {
    const { requireAuth } = await import("@/lib/auth");
    const user = await requireAuth();

    return await withRLS(user, async (tx) => {
      const rows = await tx
        .select({
          order: orders,
          itemCount: sql<number>`count(${orderItems.id})`,
        })
        .from(orders)
        .leftJoin(orderItems, eq(orderItems.orderId, orders.id))
        .where(eq(orders.userId, user.id))
        .groupBy(orders.id)
        .orderBy(desc(orders.createdAt));

      return rows.map((row) => ({
        ...row.order,
        itemCount: Number(row.itemCount),
      }));
    });
  } catch (error) {
    console.error("[getOrders] Failed to fetch orders:", error);
    return [];
  }
}

export async function getOrder(orderId: string) {
  const { requireAuth, isAdminUser } = await import("@/lib/auth");
  const user = await requireAuth();

  return await withRLS(user, async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1);

    if (!order) return null;

    if (order.userId !== user.id) {
      if (!isAdminUser(user)) {
        if (user.role !== "seller") return null;

        // A seller may only view orders that contain their own products.
        const [sellerItem] = await tx
          .select({ id: orderItems.id })
          .from(orderItems)
          .innerJoin(products, eq(orderItems.productId, products.id))
          .where(
            and(
              eq(orderItems.orderId, orderId),
              eq(products.sellerId, user.id)
            )
          )
          .limit(1);

        if (!sellerItem) return null;
      }
    }

    const items = await tx
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, orderId));

    const [shippingAddress] = await tx
      .select()
      .from(addresses)
      .where(eq(addresses.id, order.shippingAddressId))
      .limit(1);

    return { ...order, items, shippingAddress: shippingAddress ?? null };
  });
}

export async function cancelOrder(orderId: string) {
  try {
    const { requireAuth } = await import("@/lib/auth");
    const user = await requireAuth();

    return await withRLS(user, async (tx) => {
      const [order] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);

      if (!order) return { error: "Order not found" };
      if (order.userId !== user.id) return { error: "Forbidden" };
      if (!["pending", "confirmed"].includes(order.status)) {
        return { error: "Order cannot be cancelled at this stage" };
      }

      await tx
        .update(orders)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(eq(orders.id, orderId));

      const items = await tx
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId));

      for (const item of items) {
        await tx.execute(
          sql`SELECT app.adjust_product_stock(${item.productId}::uuid, ${item.quantity}::integer)`
        );
      }

      updateTag(CACHE_TAGS.products);
      revalidatePath(`/orders/${orderId}`);
      revalidatePath("/orders");

      return { success: true };
    });
  } catch (error) {
    console.error("[cancelOrder] failed:", error);
    return { error: "Failed to cancel order. Please try again." };
  }
}

export async function confirmDelivery(orderId: string) {
  try {
    const { requireAuth } = await import("@/lib/auth");
    const user = await requireAuth();

    return await withRLS(user, async (tx) => {
      const [order] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);

      if (!order) return { error: "Order not found" };
      if (order.userId !== user.id) return { error: "Forbidden" };
      if (order.status !== "shipped") return { error: "Order has not been shipped yet" };

      await tx
        .update(orders)
        .set({ status: "delivered", updatedAt: new Date() })
        .where(eq(orders.id, orderId));

      revalidatePath(`/orders/${orderId}`);
      return { success: true };
    });
  } catch (error) {
    console.error("[confirmDelivery] failed:", error);
    return { error: "Failed to confirm delivery. Please try again." };
  }
}
