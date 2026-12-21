// DOM lib's ReadableStream omits Bun's convenience reader methods; Bun 1.4.5 provides them.
interface ReadableStream<R = unknown> {
  text(): Promise<string>;
}
