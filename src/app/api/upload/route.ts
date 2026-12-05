import { NextResponse } from "next/server";
import { v2 as cloudinary } from "cloudinary";
import { getCurrentUser } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";

const ALLOWED_ROLES: readonly string[] = ["admin", "super_admin", "seller"];
// SVG is intentionally excluded: it can carry script and would be served as an
// active document from the uploads CDN.
const ALLOWED_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
];
const MAX_SIZE = 5 * 1024 * 1024; // 5MB

const DECLARED_TYPE_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
};

/** Identify an image by its magic bytes rather than trusting the MIME header. */
function detectImageType(buffer: Buffer): string | null {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  if (buffer.length >= 6 && buffer.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(4, 8).toString("ascii") === "ftyp" &&
    ["avif", "avis"].includes(buffer.subarray(8, 12).toString("ascii"))
  ) {
    return "image/avif";
  }

  return null;
}

function configureCloudinary() {
  const cloud_name = process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME;
  const api_key = process.env.CLOUDINARY_API_KEY;
  const api_secret = process.env.CLOUDINARY_API_SECRET;

  if (!cloud_name || !api_key || !api_secret) {
    throw new Error("Missing Cloudinary env vars");
  }

  cloudinary.config({
    cloud_name,
    api_key,
    api_secret,
  });
}

export async function POST(request: Request) {
  try {
    configureCloudinary();

    const user = await getCurrentUser();
    if (!user || !ALLOWED_ROLES.includes(user.role)) {
      return NextResponse.json(
        { status: "error", message: "Forbidden — insufficient permissions" },
        { status: 403 },
      );
    }

    const limited = await rateLimit(`upload:${user.id}`, 20, 60_000, {
      failClosed: true,
    });
    if (!limited.success) {
      return NextResponse.json(
        { status: "error", message: "Too many uploads. Please try again shortly." },
        { status: 429 },
      );
    }

    const formData = await request.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ status: "error", message: "No file provided" }, { status: 400 });
    }

    if (file.size > MAX_SIZE) {
      return NextResponse.json(
        { status: "error", message: "File too large. Maximum size is 5MB." },
        { status: 400 },
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Sniff the real content type instead of trusting the client-supplied MIME.
    const detectedType = detectImageType(buffer);
    if (!detectedType || !ALLOWED_TYPES.includes(detectedType)) {
      return NextResponse.json(
        { status: "error", message: "Unsupported file type. Use JPEG, PNG, WebP, GIF or AVIF." },
        { status: 400 },
      );
    }

    const declaredType = DECLARED_TYPE_ALIASES[file.type] ?? file.type;
    if (declaredType && declaredType !== detectedType) {
      return NextResponse.json(
        { status: "error", message: "File contents do not match the declared file type." },
        { status: 400 },
      );
    }

    const base64 = buffer.toString("base64");
    const dataUri = `data:${detectedType};base64,${base64}`;

    const result = await cloudinary.uploader.upload(dataUri, {
      folder: "amir-islamic",
      resource_type: "image",
      transformation: [{ quality: "auto", fetch_format: "auto" }],
    });

    return NextResponse.json({ url: result.secure_url });
  } catch (error) {
    console.error(
      "Upload error:",
      error instanceof Error ? error.message : error,
    );
    return NextResponse.json(
      { status: "error", message: "Upload failed. Please try again." },
      { status: 500 },
    );
  }
}
