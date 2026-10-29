import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";

/** JSON-RPC 2.0 over newline-delimited JSON on a child process' stdio. */
export class JsonlRpc extends EventEmitter {
  constructor({ input, output, requestTimeoutMs = 30_000 }) {
    super();
    this.input = input;
    this.output = output;
    this.requestTimeoutMs = requestTimeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.reader = null;
  }

  start() {
    if (this.reader) return;
    this.reader = createInterface({ input: this.output, crlfDelay: Infinity });
    this.reader.on("line", (line) => this.#receiveLine(line));
    this.reader.on("close", () => this.close(new Error("JSON-RPC peer closed stdout")));
    this.output.on("error", (error) => this.close(error));
    this.input.on("error", (error) => this.close(error));
  }

  request(method, params = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    this.#assertOpen();
    const id = this.nextId++;
    const message = { id, method, params };

    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Timed out waiting for JSON-RPC ${method} response`));
        }, timeoutMs)
        : null;

      this.pending.set(id, { method, resolve, reject, timer });
      this.#write(message).catch((error) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        reject(error);
      });
    });
  }

  notify(method, params = {}) {
    this.#assertOpen();
    return this.#write({ method, params });
  }

  respondToServerRequest(id, result) {
    this.#assertOpen();
    return this.#write({ id, result });
  }

  rejectServerRequest(id, code, message, data) {
    this.#assertOpen();
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return this.#write({ id, error });
  }

  close(error = new Error("JSON-RPC channel closed")) {
    if (this.closed) return;
    this.closed = true;
    this.reader?.close();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.emit("close", error);
  }

  async #write(message) {
    this.#assertOpen();
    const line = `${JSON.stringify(message)}\n`;
    await new Promise((resolve, reject) => {
      this.input.write(line, "utf8", (error) => error ? reject(error) : resolve());
    });
  }

  #receiveLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.emit("protocolError", new Error(`Invalid JSON-RPC line: ${error.message}`));
      return;
    }

    if (!message || typeof message !== "object" || (message.jsonrpc && message.jsonrpc !== "2.0")) {
      this.emit("protocolError", new Error("Received an invalid App Server JSON-RPC message"));
      return;
    }

    if (typeof message.method === "string") {
      if (Object.hasOwn(message, "id")) {
        this.emit("serverRequest", message);
      } else {
        this.emit("notification", message);
      }
      return;
    }

    if (!Object.hasOwn(message, "id")) {
      this.emit("protocolError", new Error("Received a JSON-RPC response without an id"));
      return;
    }

    const pending = this.pending.get(message.id);
    if (!pending) {
      this.emit("protocolError", new Error(`Received an unexpected JSON-RPC response id ${message.id}`));
      return;
    }

    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = new Error(message.error.message || `JSON-RPC ${pending.method} failed`);
      error.code = message.error.code;
      error.data = message.error.data;
      error.method = pending.method;
      pending.reject(error);
    } else if (Object.hasOwn(message, "result")) {
      pending.resolve(message.result);
    } else {
      pending.reject(new Error(`JSON-RPC ${pending.method} response omitted result`));
    }
  }

  #assertOpen() {
    if (this.closed) throw new Error("JSON-RPC channel is closed");
    if (!this.reader) throw new Error("JSON-RPC channel has not started");
  }
}
