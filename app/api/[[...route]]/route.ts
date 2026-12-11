import { app } from "../../../server/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export const GET = (request: Request) => app.fetch(request);
export const POST = GET;
