import { ApiClient } from "@investai/api-client";
import { DEFAULT_ANALYSIS_QUESTION } from "@investai/contracts";

const envApiUrl = process.env.EXPO_PUBLIC_API_URL;

export const api = new ApiClient({
  baseUrl: (envApiUrl && envApiUrl.trim()) || "http://10.0.2.2:3000",
});

export const DEMO_QUESTION = DEFAULT_ANALYSIS_QUESTION;
