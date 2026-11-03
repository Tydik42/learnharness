import { codexCliStatusResponse } from "@/src/server";
export const runtime = "nodejs";
export async function GET(request: Request) { return codexCliStatusResponse(request); }
