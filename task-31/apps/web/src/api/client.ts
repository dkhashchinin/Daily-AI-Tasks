import { ApiClient } from "@investai/api-client";

const configuredBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim();

export const apiClient = new ApiClient({
  baseUrl:
    configuredBaseUrl && configuredBaseUrl.length > 0
      ? configuredBaseUrl
      : typeof window !== "undefined"
        ? window.location.origin
        : "http://localhost:3000",
});
