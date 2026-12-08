export type BarbAction =
  | { kind: "usage" | "list" | "status" }
  | { kind: "remove"; deviceId: string };

export function parseBarbArgs(args?: string): BarbAction {
  const words = args?.trim().split(/\s+/u) ?? [];

  if (words.length === 2 && words[0] === "devices" && words[1] === "list") {
    return { kind: "list" };
  }

  if (
    words.length === 3 &&
    words[0] === "devices" &&
    words[1] === "remove"
  ) {
    return { kind: "remove", deviceId: words[2] };
  }

  if (words.length === 1 && words[0] === "status") {
    return { kind: "status" };
  }

  return { kind: "usage" };
}
