// MCP 要你填的表单（elicitation）：claude 用 Elicitation 钩子把它交给 agentd，在对话里摆成确认卡，你答完再回给 claude。
import type { ConfirmForm, FormField } from "@personal-agent/protocol";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** 单选的候选项：enum（可带 enumNames），或 oneOf / anyOf 里的 const + title */
function optionsOf(s: Obj): { value: string; label: string }[] | null {
  if (Array.isArray(s.enum)) {
    const names = Array.isArray(s.enumNames) ? s.enumNames : [];
    return s.enum.map((v, i) => ({
      value: String(v),
      label: str(names[i]) ?? String(v),
    }));
  }
  const list = Array.isArray(s.oneOf) ? s.oneOf : s.anyOf;
  if (!Array.isArray(list) || !list.every((o) => isObj(o) && "const" in o))
    return null;
  return (list as Obj[]).map((o) => ({
    value: String(o.const),
    label: str(o.title) ?? String(o.const),
  }));
}

function fieldOf(name: string, s: unknown, required: boolean): FormField | null {
  if (!isObj(s)) return null;
  const base = {
    name,
    label: str(s.title) ?? name,
    description: str(s.description),
    required,
  };
  if (s.type === "boolean")
    return {
      ...base,
      type: "boolean",
      default: typeof s.default === "boolean" ? s.default : null,
    };
  if (s.type === "number" || s.type === "integer")
    return {
      ...base,
      type: s.type,
      default: typeof s.default === "number" ? s.default : null,
    };
  const multi = s.type === "array";
  const options = optionsOf(multi ? (isObj(s.items) ? s.items : {}) : s);
  if (multi)
    return options
      ? {
          ...base,
          type: "multi",
          options,
          default: Array.isArray(s.default) ? s.default.map(String) : null,
        }
      : null;
  if (options)
    return { ...base, type: "select", options, default: str(s.default) };
  return s.type === "string"
    ? { ...base, type: "string", default: str(s.default) }
    : null;
}

/** 把 requested_schema 变成确认卡上的字段；有画不了的字段返回 null（退回终端里填） */
export function formFields(schema: unknown): FormField[] | null {
  if (!isObj(schema)) return null;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const fields = Object.entries(isObj(schema.properties) ? schema.properties : {})
    .map(([k, v]) => fieldOf(k, v, required.includes(k)));
  return fields.every((f) => f !== null) ? fields : null;
}

/** 核对你填的值，返回交给 MCP 的内容；不填的可选项不带。不合规抛错（文字给人看） */
export function formContent(form: ConfirmForm, values: Obj): Obj {
  const out: Obj = {};
  for (const f of form.fields) {
    const v = Object.hasOwn(values, f.name) ? values[f.name] : undefined;
    const empty =
      v === undefined || v === null || v === "" ||
      (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (f.required) throw new Error(`「${f.label}」还没填`);
      continue;
    }
    const bad = () => new Error(`「${f.label}」填的内容不对`);
    switch (f.type) {
      case "boolean":
        if (typeof v !== "boolean") throw bad();
        break;
      case "number":
      case "integer":
        if (typeof v !== "number" || !Number.isFinite(v)) throw bad();
        if (f.type === "integer" && !Number.isInteger(v)) throw bad();
        break;
      case "string":
        if (typeof v !== "string") throw bad();
        break;
      case "select":
        if (!f.options?.some((o) => o.value === v)) throw bad();
        break;
      case "multi":
        if (!Array.isArray(v) || !v.every((x) => f.options?.some((o) => o.value === x)))
          throw bad();
    }
    out[f.name] = v;
  }
  return out;
}

/** Elicitation 钩子的答复；content 只在同意时带 */
export const formOutput = (action: "accept" | "decline", content?: Obj) => ({
  hookSpecificOutput: {
    hookEventName: "Elicitation",
    action,
    ...(content ? { content } : {}),
  },
});
