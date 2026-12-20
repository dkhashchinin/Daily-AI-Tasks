import { ApiClient } from "@investai/api-client";
import { DEFAULT_ANALYSIS_QUESTION } from "@investai/contracts";

const envApiUrl = process.env.EXPO_PUBLIC_API_URL;

export const api = new ApiClient({
  baseUrl: (envApiUrl && envApiUrl.trim()) || "http://10.0.2.2:3000",
  // Agent answers may take up to AGENT_TIMEOUT_MS (60s) on the server.
  timeoutMs: 90_000,
  clientPlatform: "mobile",
});

export const DEMO_QUESTION = DEFAULT_ANALYSIS_QUESTION;
