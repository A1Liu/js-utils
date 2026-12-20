// A stand-in HTTP API on a local port. It records every call, answers from the
// responses it's given first, then from default routes, and fails its
// disposal if a response went unused.

import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export interface Call {
  method: string;
  path: string;
  body?: unknown;
}

export interface Response {
  method: string;
  path: string;
  status: number;
  body?: unknown;
  times?: number;
}

interface Answer {
  status: number;
  body: unknown;
}

export class MockApi implements AsyncDisposable {
  readonly calls: Array<Call> = [];
  private readonly rules: Array<Response & { remaining: number }> = [];
  private lastId = 1000;
  private readonly server = createServer(async (request, response) => {
    const { status, body } = await this.answer(request).catch(
      (error: unknown) => ({ status: 500, body: { error: String(error) } }),
    );
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });

  /** Answers the next matching calls with `responses`, before the routes. */
  respond(responses: Array<Response>): void {
    for (const rule of responses) {
      this.rules.push({ ...rule, remaining: rule.times ?? 1 });
    }
  }

  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  listen(): Promise<this> {
    return new Promise((resolve) =>
      this.server.listen(0, "127.0.0.1", () => resolve(this)),
    );
  }

  unused(): Array<Response> {
    return this.rules
      .filter(({ remaining }) => remaining > 0)
      .map(({ remaining: _, ...rule }) => rule);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
    const unused = this.unused();
    if (unused.length > 0) {
      throw new Error(`unused responses: ${JSON.stringify(unused)}`);
    }
  }

  private async answer(request: IncomingMessage): Promise<Answer> {
    const method = request.method ?? "GET";
    const path = request.url ?? "/";
    const call: Call = { method, path };
    this.calls.push(call);
    const rule = this.rules.find(
      (rule) =>
        rule.remaining > 0 && rule.method === method && rule.path === path,
    );
    if (rule) rule.remaining -= 1;

    let text = "";
    for await (const chunk of request) text += chunk;
    if (text !== "") call.body = JSON.parse(text);
    if (rule) return { status: rule.status, body: rule.body ?? {} };
    if (method === "POST" && path === "/users") {
      this.lastId += 1;
      return { status: 200, body: { id: this.lastId } };
    }
    if (method === "PUT" && /^\/users\/\d+$/.test(path)) {
      return { status: 200, body: {} };
    }
    return { status: 404, body: { error: `no route for ${method} ${path}` } };
  }
}
