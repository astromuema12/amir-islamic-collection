"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { z } from "zod"
import { motion } from "framer-motion"
import toast from "react-hot-toast"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Separator,
} from "@/components/ui/separator"
import {
  Lock,
  Bell,
  Mail,
  Smartphone,
  ShieldCheck,
  AlertTriangle,
  Trash2,
  ExternalLink,
} from "lucide-react"
import {
  deleteAccount,
  changePassword,
  getTwoFactorStatus,
  beginTwoFactorSetup,
  enableTwoFactor,
  disableTwoFactor,
} from "@/lib/actions/auth-actions"
import { useWishlistStore } from "@/store/wishlist-store"

const passwordSchema = z
  .object({
    currentPassword: z.string().min(6, "Password must be at least 6 characters"),
    newPassword: z.string().min(8, "Password must be at least 8 characters"),
    confirmPassword: z.string(),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: "Passwords don't match",
    path: ["confirmPassword"],
  })

type PasswordFormData = z.infer<typeof passwordSchema>

export default function SettingsPage() {
  const router = useRouter()
  const [passwordLoading, setPasswordLoading] = useState(false)
  const [emailNotifs, setEmailNotifs] = useState(true)
  const [smsNotifs, setSmsNotifs] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deleteLoading, setDeleteLoading] = useState(false)
  const [twoFactorEnabled, setTwoFactorEnabled] = useState(false)
  const [twoFactorLoading, setTwoFactorLoading] = useState(true)
  const [setupOpen, setSetupOpen] = useState(false)
  const [setupBusy, setSetupBusy] = useState(false)
  const [setupCode, setSetupCode] = useState("")
  const [setupData, setSetupData] = useState<{
    secret: string
    uri: string
    issuer: string
    account: string
  } | null>(null)
  const [disableOpen, setDisableOpen] = useState(false)
  const [disableBusy, setDisableBusy] = useState(false)
  const [disablePassword, setDisablePassword] = useState("")
  const [disableCode, setDisableCode] = useState("")

  useEffect(() => {
    let active = true
    getTwoFactorStatus()
      .then((result) => {
        if (active && "enabled" in result && typeof result.enabled === "boolean") {
          setTwoFactorEnabled(result.enabled)
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setTwoFactorLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<PasswordFormData>({
    resolver: zodResolver(passwordSchema),
  })

  const onSubmitPassword = async (data: PasswordFormData) => {
    setPasswordLoading(true)
    try {
      const fd = new FormData()
      fd.set("currentPassword", data.currentPassword)
      fd.set("newPassword", data.newPassword)
      const result = await changePassword(fd)
      if (result.error) {
        toast.error(result.error)
      } else {
        toast.success("Password changed successfully")
        reset()
      }
    } catch {
      toast.error("Failed to change password")
    } finally {
      setPasswordLoading(false)
    }
  }

  const handleStartTwoFactorSetup = async () => {
    setSetupBusy(true)
    try {
      const result = await beginTwoFactorSetup()
      if (!("success" in result)) {
        toast.error(result.error)
        return
      }
      setSetupData({
        secret: result.secret,
        uri: result.uri,
        issuer: result.issuer,
        account: result.account,
      })
      setSetupCode("")
      setSetupOpen(true)
    } catch {
      toast.error("Failed to start two-factor setup")
    } finally {
      setSetupBusy(false)
    }
  }

  const handleEnableTwoFactor = async () => {
    if (!/^\d{6}$/.test(setupCode.trim())) {
      toast.error("Enter the 6-digit code from your authenticator app")
      return
    }
    setSetupBusy(true)
    try {
      const fd = new FormData()
      fd.set("code", setupCode.trim())
      const result = await enableTwoFactor(fd)
      if (!("success" in result)) {
        toast.error(result.error)
        return
      }
      setTwoFactorEnabled(true)
      setSetupOpen(false)
      setSetupData(null)
      setSetupCode("")
      toast.success("Two-factor authentication enabled")
    } catch {
      toast.error("Failed to enable two-factor authentication")
    } finally {
      setSetupBusy(false)
    }
  }

  const handleDisableTwoFactor = async () => {
    if (!disablePassword && !/^\d{6}$/.test(disableCode.trim())) {
      toast.error("Enter your password or a 6-digit authentication code")
      return
    }
    setDisableBusy(true)
    try {
      const fd = new FormData()
      if (disablePassword) fd.set("password", disablePassword)
      if (disableCode) fd.set("code", disableCode.trim())
      const result = await disableTwoFactor(fd)
      if (!("success" in result)) {
        toast.error(result.error)
        return
      }
      setTwoFactorEnabled(false)
      setDisableOpen(false)
      setDisablePassword("")
      setDisableCode("")
      toast.success("Two-factor authentication disabled")
    } catch {
      toast.error("Failed to disable two-factor authentication")
    } finally {
      setDisableBusy(false)
    }
  }

  const handleDeleteAccount = async () => {
    setDeleteLoading(true)
    try {
      const result = await deleteAccount()
      if (result.success) {
        useWishlistStore.getState().clearWishlist()
        toast.success("Account deleted successfully")
        setDeleteDialogOpen(false)
        router.push("/")
      } else {
        toast.error(result.error || "Failed to delete account")
      }
    } catch {
      toast.error("Failed to delete account")
    } finally {
      setDeleteLoading(false)
    }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h2 className="font-serif text-2xl font-bold text-foreground">
          Settings
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage your account settings and preferences
        </p>
      </div>

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
      >
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Lock className="h-5 w-5 text-primary" />
              Change Password
            </CardTitle>
            <CardDescription>
              Update your password to keep your account secure
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={handleSubmit(onSubmitPassword)}
              className="space-y-4"
            >
              <Input
                label="Current Password"
                type="password"
                placeholder="Enter current password"
                error={errors.currentPassword?.message}
                {...register("currentPassword")}
              />
              <Input
                label="New Password"
                type="password"
                placeholder="Enter new password"
                error={errors.newPassword?.message}
                {...register("newPassword")}
              />
              <Input
                label="Confirm New Password"
                type="password"
                placeholder="Confirm new password"
                error={errors.confirmPassword?.message}
                {...register("confirmPassword")}
              />
              <div className="flex justify-end">
                <Button
                  type="submit"
                  isLoading={passwordLoading}
                  className="gap-2"
                >
                  <Lock className="h-4 w-4" />
                  Update Password
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </motion.div>

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, delay: 0.05 }}
      >
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-primary" />
              Two-Factor Authentication
            </CardTitle>
            <CardDescription>
              Add an extra layer of security with an authenticator app
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-4 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {twoFactorLoading
                    ? "Checking status..."
                    : twoFactorEnabled
                      ? "Enabled"
                      : "Not enabled"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {twoFactorEnabled
                    ? "You will be asked for a code from your authenticator app when signing in."
                    : "Protect your account with a time-based one-time code."}
                </p>
              </div>
              {twoFactorEnabled ? (
                <Button
                  variant="outline"
                  onClick={() => setDisableOpen(true)}
                  disabled={twoFactorLoading}
                >
                  Disable
                </Button>
              ) : (
                <Button
                  onClick={handleStartTwoFactorSetup}
                  isLoading={setupBusy}
                  disabled={twoFactorLoading}
                >
                  Enable 2FA
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </motion.div>

      <Dialog open={setupOpen} onOpenChange={setSetupOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Set up two-factor authentication</DialogTitle>
            <DialogDescription>
              Add this account to your authenticator app, then enter the
              6-digit code to confirm.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <p className="text-sm font-medium text-foreground">
                Manual setup key
              </p>
              <code className="mt-1 block break-all rounded-md border bg-muted/40 p-2 text-xs">
                {setupData?.secret || "Generating..."}
              </code>
              <p className="mt-1 text-xs text-muted-foreground">
                Account: {setupData?.account} · Issuer: {setupData?.issuer}
              </p>
            </div>
            <Input
              label="Authentication code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              maxLength={6}
              value={setupCode}
              onChange={(e) =>
                setSetupCode(e.target.value.replace(/\D/g, "").slice(0, 6))
              }
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSetupOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleEnableTwoFactor} isLoading={setupBusy}>
              Verify &amp; enable
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disableOpen} onOpenChange={setDisableOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disable two-factor authentication</DialogTitle>
            <DialogDescription>
              Confirm with your password or a current authenticator code.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <Input
              label="Password"
              type="password"
              placeholder="Enter your password"
              value={disablePassword}
              onChange={(e) => setDisablePassword(e.target.value)}
            />
            <Input
              label="Or authentication code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
              maxLength={6}
              value={disableCode}
              onChange={(e) =>
                setDisableCode(e.target.value.replace(/\D/g, "").slice(0, 6))
              }
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDisableOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={handleDisableTwoFactor}
              isLoading={disableBusy}
            >
              Disable 2FA
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, delay: 0.1 }}
      >
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Bell className="h-5 w-5 text-primary" />
              Notification Preferences
            </CardTitle>
            <CardDescription>
              Choose how you want to receive notifications
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="flex items-center justify-between">
              <div className="flex items-start gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Mail className="h-4 w-4" />
                </div>
                <div>
                  <Label
                    htmlFor="email-notif"
                    className="text-sm font-medium"
                  >
                    Email Notifications
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Receive order updates, promotions, and security alerts via email
                  </p>
                </div>
              </div>
              <Switch
                id="email-notif"
                checked={emailNotifs}
                onCheckedChange={setEmailNotifs}
              />
            </div>

            <Separator />

            <div className="flex items-center justify-between">
              <div className="flex items-start gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Smartphone className="h-4 w-4" />
                </div>
                <div>
                  <Label
                    htmlFor="sms-notif"
                    className="text-sm font-medium"
                  >
                    SMS Notifications
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Get shipping updates and delivery alerts via SMS
                  </p>
                </div>
              </div>
              <Switch
                id="sms-notif"
                checked={smsNotifs}
                onCheckedChange={setSmsNotifs}
              />
            </div>
          </CardContent>
        </Card>
      </motion.div>

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, delay: 0.2 }}
      >
        <Card className="border-destructive/20">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5" />
              Danger Zone
            </CardTitle>
            <CardDescription>
              Irreversible actions for your account
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between rounded-lg border border-destructive/20 bg-destructive/5 p-4">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Delete Account
                </p>
                <p className="text-xs text-muted-foreground">
                  Permanently delete your account and all associated data
                </p>
              </div>
              <Dialog
                open={deleteDialogOpen}
                onOpenChange={setDeleteDialogOpen}
              >
                <DialogTrigger asChild>
                  <Button variant="danger" className="gap-2 shrink-0">
                    <Trash2 className="h-4 w-4" />
                    Delete Account
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle className="flex items-center gap-2 text-destructive">
                      <AlertTriangle className="h-5 w-5" />
                      Delete Account
                    </DialogTitle>
                    <DialogDescription>
                      This action is permanent and irreversible. Please read the
                      following carefully before proceeding.
                    </DialogDescription>
                  </DialogHeader>
                  <div className="space-y-3">
                    <div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm">
                      <p className="font-medium text-destructive">Will be permanently deleted:</p>
                      <ul className="mt-1 list-inside list-disc space-y-0.5 text-muted-foreground">
                        <li>Profile information, photo, and saved addresses</li>
                        <li>Wishlist, cart, and product reviews</li>
                        <li>Notification preferences and history</li>
                        <li>Seller profile and store data</li>
                        <li>Active sessions — you will be logged out</li>
                      </ul>
                    </div>
                    <div className="rounded-lg border border-muted bg-muted/30 p-3 text-sm">
                      <p className="font-medium text-foreground">May be retained for legal purposes:</p>
                      <ul className="mt-1 list-inside list-disc space-y-0.5 text-muted-foreground">
                        <li>Completed order records (7 years, tax compliance)</li>
                        <li>Financial transaction logs (fraud prevention)</li>
                        <li>Anonymized analytics data</li>
                      </ul>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      <Link
                        href="/account-deletion"
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                        target="_blank"
                      >
                        <ExternalLink className="h-3 w-3" />
                        View full Account Deletion Policy
                      </Link>
                    </div>
                  </div>
                  <DialogFooter className="flex-col sm:flex-row gap-2">
                    <Button
                      variant="outline"
                      onClick={() => setDeleteDialogOpen(false)}
                      className="w-full sm:w-auto"
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="danger"
                      isLoading={deleteLoading}
                      onClick={handleDeleteAccount}
                      className="w-full sm:w-auto"
                    >
                      Yes, Delete My Account
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
          </CardContent>
        </Card>
      </motion.div>
    </div>
  )
}
