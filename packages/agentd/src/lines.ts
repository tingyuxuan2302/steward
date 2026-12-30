// 按 \n 切 JSON 行。不用 node:readline：它把 U+2028 / U+2029 也当换行，
// 而 JSON.stringify 不转义这两个字符，正文里带了就会把一条 JSON 切断。
import { StringDecoder } from "node:string_decoder";

export class LineSplitter {
  private decoder = new StringDecoder("utf8");
  private partial = "";

  /** 喂一块，返回凑齐的完整行（不含换行符） */
  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const lines = (this.partial + text).split("\n");
    this.partial = lines.pop() ?? "";
    return lines;
  }

  /** 流结束：最后一行没有换行符时在这里拿 */
  end(): string[] {
    const rest = this.partial + this.decoder.end();
    this.partial = "";
    return rest ? [rest] : [];
  }
}

export async function* readLines(
  input: AsyncIterable<Buffer | string>,
): AsyncGenerator<string> {
  const splitter = new LineSplitter();
  for await (const chunk of input) yield* splitter.push(chunk);
  yield* splitter.end();
}
