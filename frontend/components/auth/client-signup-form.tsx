"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/components/ui/use-toast";
import api from "@/lib/api";
import {
  clientSignupRequest,
  isSignupClosedError,
  SIGNUP_CLOSED_MESSAGE,
} from "@/lib/client-signup-token";

const signupSchema = z.object({
  password: z.string().min(8, "Password must be at least 8 characters"),
  confirmPassword: z.string().min(8, "Password must be at least 8 characters"),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

type SignupFormData = z.infer<typeof signupSchema>;

/**
 * Client-portal signup form. The page that renders it supplies the
 * invitation token (from the URL fragment, or from the old path link); the
 * token is sent in the POST body only (PO-TOK-URL, PO157-R2-B3-1).
 */
export function ClientSignupForm({ token }: { token: string | null }) {
  const [isLoading, setIsLoading] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  // R2-1 (PO-ROUTES-1): SELF_SIGNUP_DISABLED answers the signup POST with a
  // bare 404 ("Not Found"). Any other 404 (bad/reused invitation token) or a
  // 403 is a normal error, kept as the error toast with the server's message.
  const [signupClosed, setSignupClosed] = useState(false);
  const router = useRouter();
  const { toast } = useToast();

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<SignupFormData>({
    resolver: zodResolver(signupSchema),
  });

  const onSubmit = async (data: SignupFormData) => {
    if (!token) {
      toast({
        title: "Error",
        description: "Invalid signup token",
        variant: "destructive",
      });
      return;
    }

    setIsLoading(true);

    try {
      const { url, body } = clientSignupRequest(token, data);
      const response = await api.post(url, body);

      const { access_token, user } = response.data;

      // Save authentication data
      localStorage.setItem("access_token", access_token);
      localStorage.setItem("user", JSON.stringify(user));
      localStorage.setItem("userRole", user.role || "CLIENT");

      toast({
        title: "Success",
        description: "Your account has been created successfully!",
      });

      // Redirect to client portal dashboard
      router.push("/client-portal/dashboard");
    } catch (error: any) {
      if (isSignupClosedError(error)) {
        setSignupClosed(true);
        return;
      }
      const raw = error.response?.data?.message;
      const errorMessage =
        (Array.isArray(raw) ? raw.join(" ") : raw) ||
        "Failed to create account. The invitation may have expired.";
      if (error.response?.status === 410) {
        setInviteError(errorMessage);
      }

      toast({
        title: error.response?.status === 410 ? "Invitation expired" : "Error",
        description: errorMessage,
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/50 p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-1">
          <Link href="/" className="text-2xl font-bold text-primary text-center mb-4">
            Project Ops
          </Link>
          <CardTitle className="text-2xl">
            {signupClosed ? "Sign-up is closed" : "Create Your Account"}
          </CardTitle>
        <CardDescription>
          {inviteError
            ? "This invitation can no longer be used."
            : "Set up your password to complete your client account registration"}
        </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {signupClosed ? (
            <p className="text-sm text-foreground" role="alert">
              {SIGNUP_CLOSED_MESSAGE}
            </p>
          ) : inviteError ? (
            <p className="text-sm text-destructive" role="alert">
              {inviteError}
            </p>
          ) : (
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                placeholder="Enter your password"
                {...register("password")}
                disabled={isLoading}
              />
              {errors.password && (
                <p className="text-sm text-destructive">{errors.password.message}</p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="confirmPassword">Confirm Password</Label>
              <Input
                id="confirmPassword"
                type="password"
                placeholder="Confirm your password"
                {...register("confirmPassword")}
                disabled={isLoading}
              />
              {errors.confirmPassword && (
                <p className="text-sm text-destructive">{errors.confirmPassword.message}</p>
              )}
            </div>

            <div className="rounded-lg bg-muted p-3 text-sm">
              <p className="font-medium mb-1">Password Requirements:</p>
              <ul className="list-disc list-inside space-y-1 text-muted-foreground">
                <li>At least 8 characters long</li>
                <li>Both passwords must match</li>
              </ul>
            </div>

            <Button type="submit" className="w-full" disabled={isLoading}>
              {isLoading ? "Creating Account..." : "Create Account"}
            </Button>
          </form>
          )}

          <div className="text-center text-sm text-muted-foreground">
            Already have an account?{" "}
            <Link href="/auth/login" className="text-primary hover:underline">
              Sign In
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
