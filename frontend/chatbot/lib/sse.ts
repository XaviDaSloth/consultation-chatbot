/**
 * Incremental parser for Server-Sent Events. Network chunks can split an event
 * anywhere, so text is buffered until a blank line ends the event.
 */
export function createSSEParser(onData: (data: string) => void) {
  let buffer = "";

  function emit(block: string) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data) onData(data);
  }

  return {
    push(text: string) {
      buffer += text.replace(/\r\n/g, "\n");
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      blocks.forEach(emit);
    },
    end() {
      if (buffer.trim()) emit(buffer);
      buffer = "";
    },
  };
}
