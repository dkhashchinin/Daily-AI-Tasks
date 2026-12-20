import { ApiClient } from "@investai/api-client";

const configuredBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim();

export const apiClient = new ApiClient({
  baseUrl:
    configuredBaseUrl && configuredBaseUrl.length > 0
      ? configuredBaseUrl
      : typeof window !== "undefined"
        ? window.location.origin
        : "http://localhost:3000",
  // Agent answers may take up to AGENT_TIMEOUT_MS (60s) on the server.
  timeoutMs: 90_000,
  clientPlatform: "web",
});
