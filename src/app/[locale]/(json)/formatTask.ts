import { preprocessJson } from "@/app/utils/jsonUtils";
import { safeStringify } from "./jsonValues";

export function run({ source }: { source: string }) {
  return safeStringify(preprocessJson(source), 2);
}
