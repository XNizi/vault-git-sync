export interface HttpRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Ask for the raw body as bytes (arrayBuffer) instead of text. */
  binary?: boolean;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>; // lower-cased names
  text: string;
  /** Present when the request asked for binary. */
  bytes?: Uint8Array;
}

/** Transport. The plugin wraps Obsidian's requestUrl; tests use an in-memory fake. Throws NetworkError on transport failure. */
export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}
