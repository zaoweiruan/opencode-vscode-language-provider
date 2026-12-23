import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { ConfigurationError } from "./types";

function lineAndColumn(text: string, offset: number): { line: number; column: number } {
  const prefix = text.slice(0, offset);
  const lineBreaks = prefix.match(/\r\n|\r|\n/g);
  const lastLineBreak = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf("\r"));
  return {
    line: (lineBreaks?.length ?? 0) + 1,
    column: prefix.length - lastLineBreak,
  };
}

export function parseJsonc(text: string, sourceLabel: string): unknown {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true }) as unknown;
  if (errors.length > 0) {
    const firstError = errors[0];
    const location = lineAndColumn(text, firstError.offset);
    throw new ConfigurationError(
      "invalidJsonc",
      `Invalid ${sourceLabel} JSONC (${printParseErrorCode(firstError.error)}) at line ${location.line}, column ${location.column}`,
      location.line,
      location.column,
    );
  }
  return value;
}
