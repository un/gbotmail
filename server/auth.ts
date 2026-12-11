import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins/email-otp";
import { db, mail, origin, required, resend } from "./config";

function createAuth() {
  return betterAuth({
    appName: "GBotMail",
    baseURL: origin(),
    secret: required("BETTER_AUTH_SECRET"),
    database: db(),
    rateLimit: { enabled: true, storage: "database" },
    advanced: { ipAddress: { ipAddressHeaders: ["x-real-ip", "x-forwarded-for"] } },
    plugins: [
      emailOTP({
        storeOTP: "hashed",
        expiresIn: 300,
        async sendVerificationOTP({ email, otp }) {
          await mail(
            resend().emails.send({
              from: "GBotMail <login@gbot.email>",
              to: email,
              subject: "Your GBotMail sign-in code",
              text: `Your GBotMail code is ${otp}. It expires in 5 minutes. If you didn't request this, you can ignore this email.`,
            }),
          );
        },
      }),
    ],
  });
}

let instance: ReturnType<typeof createAuth> | undefined;
export const auth = () => (instance ??= createAuth());
