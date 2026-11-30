const ENDPOINTS = {
  forecast: "https://api.open-meteo.com/v1/forecast",
  archive: "https://archive-api.open-meteo.com/v1/archive",
  geocoding: "https://geocoding-api.open-meteo.com/v1/search",
} as const;

export type OpenMeteoApi = keyof typeof ENDPOINTS;

export type Fetch = (request: Request) => Promise<Response>;

export interface OpenMeteo {
  get(api: OpenMeteoApi, params: Record<string, string>): Promise<unknown>;
}

export class OpenMeteoUnavailable extends Error {}

export function openMeteoClient(fetchFn: Fetch = fetch): OpenMeteo {
  return {
    async get(api, params) {
      const url = new URL(ENDPOINTS[api]);
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);

      let response: Response;
      try {
        response = await fetchFn(new Request(url.href));
      } catch (error) {
        throw new OpenMeteoUnavailable(`Open-Meteo ${api} request failed.`, { cause: error });
      }
      if (!response.ok) {
        throw new OpenMeteoUnavailable(`Open-Meteo ${api} answered ${response.status}.`);
      }
      try {
        return await response.json();
      } catch (error) {
        throw new OpenMeteoUnavailable(`Open-Meteo ${api} returned invalid JSON.`, {
          cause: error,
        });
      }
    },
  };
}
