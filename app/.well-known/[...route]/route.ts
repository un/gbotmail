import { discovery } from "../../../server/oauth";

export const GET = (request: Request) => discovery.fetch(request);
