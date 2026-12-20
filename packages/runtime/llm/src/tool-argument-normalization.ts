import type { JsonValue } from "./types.js";

type SchemaNode = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectBranches(schema: SchemaNode): SchemaNode[] {
  const branches: SchemaNode[] = [schema];
  for (const key of ["anyOf", "oneOf"] as const) {
    const list = schema[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (isRecord(item)) branches.push(...collectBranches(item));
      }
    }
  }
  return branches;
}

function branchTypes(branch: SchemaNode): Set<string> {
  const types = new Set<string>();
  const rawType = branch.type;
  if (typeof rawType === "string") {
    types.add(rawType);
  } else if (Array.isArray(rawType)) {
    for (const item of rawType) {
      if (typeof item === "string") types.add(item);
    }
  }
  if (types.size === 0) {
    if (isRecord(branch.properties)) types.add("object");
    if (isRecord(branch.items)) types.add("array");
    if (Array.isArray(branch.enum)) {
      for (const item of branch.enum) {
        if (item === null) types.add("null");
        else if (typeof item === "string") types.add("string");
        else if (typeof item === "number") types.add(Number.isInteger(item) ? "integer" : "number");
        else if (typeof item === "boolean") types.add("boolean");
      }
    }
  }
  return types;
}

function allowedTypes(schema: SchemaNode): Set<string> {
  const types = new Set<string>();
  for (const branch of collectBranches(schema)) {
    for (const t of branchTypes(branch)) types.add(t);
  }
  return types;
}

function allowsLiteral(schema: SchemaNode, literal: string): boolean {
  for (const branch of collectBranches(schema)) {
    if (branch.const === literal) return true;
    if (Array.isArray(branch.enum) && branch.enum.includes(literal)) return true;
  }
  return false;
}

function stringBranchMinLength(schema: SchemaNode): number {
  let min = 0;
  for (const branch of collectBranches(schema)) {
    if (branchTypes(branch).has("string") && typeof branch.minLength === "number") {
      min = Math.max(min, branch.minLength);
    }
  }
  return min;
}

function objectBranches(schema: SchemaNode): SchemaNode[] {
  return collectBranches(schema).filter((branch) => branchTypes(branch).has("object") || isRecord(branch.properties));
}

function arrayBranches(schema: SchemaNode): SchemaNode[] {
  return collectBranches(schema).filter((branch) => branchTypes(branch).has("array") || isRecord(branch.items));
}

function maxCharsCeiling(schema: SchemaNode): number | null {
  let limit: number | null = null;
  for (const branch of collectBranches(schema)) {
    const types = branchTypes(branch);
    if (!types.has("integer") && !types.has("number")) continue;
    if (typeof branch.maximum === "number" && Number.isSafeInteger(branch.maximum) && branch.maximum >= 1) {
      limit = limit === null ? branch.maximum : Math.min(limit, branch.maximum);
    }
  }
  return limit;
}

function selectObjectBranch(value: Record<string, unknown>, branches: readonly SchemaNode[]): SchemaNode | null {
  const withProperties = branches.filter((branch) => isRecord(branch.properties));
  if (withProperties.length === 0) return null;
  if (withProperties.length === 1) return withProperties[0]!;
  const keys = Object.keys(value);
  let best = withProperties[0]!;
  let bestScore = -1;
  for (const branch of withProperties) {
    const props = branch.properties as Record<string, unknown>;
    const required = Array.isArray(branch.required) ? branch.required : [];
    let score = 0;
    for (const key of keys) {
      if (Object.hasOwn(props, key)) score += 2;
    }
    for (const req of required) {
      if (typeof req === "string" && Object.hasOwn(value, req)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = branch;
    }
  }
  return best;
}

function normalizeNode(
  value: unknown,
  schema: SchemaNode,
  keyName: string | undefined,
  isRequired: boolean,
): unknown {
  const types = allowedTypes(schema);

  // 1. 字符串类型的安全归一化（仅针对明确的传输/序列化偏差，不猜业务语义）
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!types.has("string")) {
      // 仅在允许 null 且不允许 string 时，将空串或 JSON 字面量 "null" 转为 null；
      // 绝不把 "none" 等具有语义含义的词当作空值，以免将无效目标静默降级为默认目标。
      if (types.has("null") && (trimmed.length === 0 || /^null$/iu.test(trimmed))) {
        return null;
      }
      // 允许 object 且收到 JSON 字符串化对象时解包并继续按对象 schema 校验
      if (types.has("object") && trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isRecord(parsed)) {
            return normalizeNode(parsed, schema, keyName, isRequired);
          }
        } catch {
          // 语法非法则保持原样，交由外层返回明确的格式校验错误
        }
      }
      // 允许 array 且收到 JSON 字符串化数组时解包
      if (types.has("array") && trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            return normalizeNode(parsed, schema, keyName, isRequired);
          }
        } catch {
          // 保持原样交由 Ajv 报告
        }
      }
      // 允许 integer 且收到合法整数字符串（如 "1"、"138"）时安全转换，不接受小数或带单位文本
      if (types.has("integer") && /^[+-]?\d+$/u.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed)) {
          return normalizeNode(parsed, schema, keyName, isRequired);
        }
      } else if (types.has("number") && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) {
          return parsed;
        }
      }
      // 允许 boolean 且收到 "true"/"false" 字符串时安全转换
      if (types.has("boolean")) {
        if (/^true$/iu.test(trimmed)) return true;
        if (/^false$/iu.test(trimmed)) return false;
      }
      return value;
    }

    // 同时允许 null 和非空字符串（minLength >= 1，如 matchedEvidenceId / sourceReference）时，
    // 空串或字面量 "null" 表示“无”，安全转为 null，绝不猜测业务编号。
    if (
      types.has("null") &&
      stringBranchMinLength(schema) >= 1 &&
      (trimmed.length === 0 || (trimmed.toLowerCase() === "null" && !allowsLiteral(schema, trimmed)))
    ) {
      return null;
    }
    return value;
  }

  // 2. 只读分页窗口大小（maxChars）超出 schema 上限时安全钳位到上限，避免整轮中断
  if (
    keyName === "maxChars" &&
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1
  ) {
    const ceiling = maxCharsCeiling(schema);
    if (ceiling !== null && value > ceiling) {
      return ceiling;
    }
  }

  // 3. 递归处理对象属性
  if (isRecord(value)) {
    const objBranches = objectBranches(schema);
    // 可选且允许 null 的复合对象字段（如 proposal/confirmation）收到空对象 {} 占位时，
    // 仅当所有对象分支都要求至少一个必填属性时，才把 {} 归一化为 null；绝不吞掉部分填写的对象。
    if (
      !isRequired &&
      types.has("null") &&
      Object.keys(value).length === 0 &&
      objBranches.length > 0 &&
      objBranches.every((branch) => Array.isArray(branch.required) && branch.required.length > 0)
    ) {
      return null;
    }

    const branch = selectObjectBranch(value, objBranches);
    if (!branch || !isRecord(branch.properties)) return value;
    const properties = branch.properties as Record<string, unknown>;
    const requiredSet = new Set(
      Array.isArray(branch.required)
        ? branch.required.filter((item): item is string => typeof item === "string")
        : [],
    );

    const normalized: Record<string, unknown> = {};
    for (const [propKey, propVal] of Object.entries(value)) {
      const propSchema = properties[propKey];
      if (!isRecord(propSchema)) {
        // 未知属性原样保留，让 additionalProperties: false 诚实校验，避免静默丢数据
        normalized[propKey] = propVal;
        continue;
      }
      const propRequired = requiredSet.has(propKey);
      const propTypes = allowedTypes(propSchema);
      // 非必填且不允许 null 的可选字段收到 null（模型常用的“不提供”写法）时安全省略
      if (propVal === null && !propRequired && !propTypes.has("null")) {
        continue;
      }
      normalized[propKey] = normalizeNode(propVal, propSchema, propKey, propRequired);
    }
    return normalized;
  }

  // 4. 递归处理数组元素
  if (Array.isArray(value)) {
    const arrBranches = arrayBranches(schema);
    const itemSchema = arrBranches.find((branch) => isRecord(branch.items))?.items;
    if (!isRecord(itemSchema)) return value;
    return value.map((item) => normalizeNode(item, itemSchema, undefined, true));
  }

  return value;
}

/**
 * 尝试解析工具调用原始参数 JSON。
 * - 空参数串（"" 或纯空白）在对象 Schema 下安全视为 "{}"（缺失必填项仍由后续 Schema 校验拦截）。
 * - 根值被二次 JSON 字符串化（如 "\"{\\\"a\\\":1}\""）时解包一次。
 */
export function parseToolRawArguments(
  rawArguments: string,
  schema: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly value: unknown; readonly unwrapped: boolean } | { readonly ok: false } {
  const trimmed = rawArguments.trim();
  if (trimmed.length === 0) {
    if (allowedTypes(schema).has("object")) {
      return { ok: true, value: {}, unwrapped: true };
    }
    return { ok: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments) as unknown;
  } catch {
    return { ok: false };
  }
  if (typeof parsed === "string" && allowedTypes(schema).has("object")) {
    const inner = parsed.trim();
    if (inner.startsWith("{") && inner.endsWith("}")) {
      try {
        const unwrapped: unknown = JSON.parse(inner);
        if (isRecord(unwrapped)) {
          return { ok: true, value: unwrapped, unwrapped: true };
        }
      } catch {
        // 二次解包失败时保留外层值，由后续校验返回明确类型错误
      }
    }
  }
  return { ok: true, value: parsed, unwrapped: false };
}

/**
 * 依据工具声明的 JSON Schema 执行保守、无语义猜测的参数归一化。
 * 绝不猜测用户选择、权限、证据编号、稿件版本或正文内容。
 */
export function normalizeToolArguments(
  value: unknown,
  schema: Readonly<Record<string, unknown>>,
): unknown {
  return normalizeNode(value, schema, undefined, true);
}

function valueAtPointer(root: unknown, pointer: string): unknown {
  if (pointer === "" || pointer === "/") return root;
  const segments = pointer
    .replace(/^\//u, "")
    .split("/")
    .map((part) => part.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isRecord(current)) {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/** 读取 JSON Pointer 对应位置的值类型名称（仅返回类型名，绝不暴露原始私密内容）。 */
export function valueTypeAtPointer(root: unknown, pointer: string): string {
  return describeValueType(valueAtPointer(root, pointer));
}

const SAFE_REF_ID = /^[A-Z][0-9]{1,6}$/u;
const SAFE_BLOCK_REF_ID = /^(?:P\d+(?:\.\d+)?|B\d+|[A-Z]{1,4}\d{1,6})$/u;
const REF_ID_KEYS = ["claimId", "matchedEvidenceId", "evidenceId", "evidence_id", "source_id", "sourceId", "blockId"] as const;

function collectSafeRecordRefs(record: Record<string, unknown>, out: string[]): void {
  for (const key of REF_ID_KEYS) {
    const val = record[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      const valid = key === "blockId" ? SAFE_BLOCK_REF_ID.test(trimmed) : SAFE_REF_ID.test(trimmed);
      if (valid && !out.includes(trimmed) && out.length < 4) out.push(trimmed);
    } else if (key === "matchedEvidenceId" && Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && SAFE_REF_ID.test(item.trim()) && !out.includes(item.trim()) && out.length < 4) {
          out.push(item.trim());
        }
      }
    }
  }
  const matchedList = record.matchedEvidenceIds;
  if (Array.isArray(matchedList)) {
    for (const item of matchedList) {
      if (typeof item === "string" && SAFE_REF_ID.test(item.trim()) && !out.includes(item.trim()) && out.length < 4) {
        out.push(item.trim());
      }
    }
  }
}

/** 仅从校验出错条目本身或其直接所属条目中提取安全编号（如 C003、E042），绝不泄漏正文、密钥或猜测编号。 */
export function extractIssueReferenceIds(root: unknown, pointer: string): readonly string[] {
  const refs: string[] = [];
  const target = valueAtPointer(root, pointer);
  if (isRecord(target)) {
    collectSafeRecordRefs(target, refs);
  }
  if (refs.length === 0 && pointer.includes("/")) {
    const parentPointer = pointer.slice(0, pointer.lastIndexOf("/"));
    const parent = valueAtPointer(root, parentPointer);
    if (isRecord(parent)) {
      collectSafeRecordRefs(parent, refs);
    }
  }
  return refs;
}

/** 将 JSON Pointer 转成可读字段路径（如 /claims/0/risk -> claims[0].risk）。 */
export function formatPointerPath(pointer: string): string {
  const cleaned = pointer.replace(/^\//u, "");
  if (!cleaned) return "";
  const parts = cleaned.split("/").map((part) => part.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  let result = "";
  for (const part of parts) {
    if (/^\d+$/u.test(part)) {
      result += `[${part}]`;
    } else {
      result = result ? `${result}.${part}` : part;
    }
  }
  return result;
}

function describeValueType(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export interface ToolSchemaIssueView {
  readonly path: string;
  readonly rule: string;
  readonly message: string;
  readonly expected: JsonValue;
  readonly receivedType?: string;
  readonly itemRefs?: readonly string[];
}

/** 将 toolSchemaFeedback 转成精炼、具体到字段路径、期望类型与关联编号的纠错提示，绝不泄漏用户原文。 */
export function formatToolSchemaCorrectionHint(feedback: {
  readonly toolName: string;
  readonly issues: readonly ToolSchemaIssueView[];
}): string {
  const lines = feedback.issues.slice(0, 6).map((issue) => {
    const formattedRel = formatPointerPath(issue.path);
    const fieldPath = formattedRel ? `${feedback.toolName}.${formattedRel}` : feedback.toolName;
    const received = issue.receivedType ? `，实际收到 ${issue.receivedType}` : "";
    const refSuffix = issue.itemRefs && issue.itemRefs.length > 0 ? `（关联条目：${issue.itemRefs.join("、")}）` : "";
    const expected = issue.expected && typeof issue.expected === "object" && !Array.isArray(issue.expected)
      ? issue.expected as Record<string, unknown>
      : null;
    if (issue.rule === "required" && typeof expected?.missingProperty === "string") {
      const missing = expected.missingProperty;
      const missingPath = formattedRel === missing || formattedRel.endsWith(`.${missing}`)
        ? fieldPath
        : `${fieldPath}.${missing}`;
      return `- 缺少必填字段 ${missingPath}${refSuffix}`;
    }
    if (issue.rule === "additionalProperties" && typeof expected?.additionalProperty === "string") {
      const extra = expected.additionalProperty;
      const extraPath = formattedRel === extra || formattedRel.endsWith(`.${extra}`)
        ? fieldPath
        : `${fieldPath}.${extra}`;
      return `- 多余字段 ${extraPath}（不在允许列表中，请移除或移到正确层级）${refSuffix}`;
    }
    if (issue.rule === "enum" && Array.isArray(expected?.allowedValues)) {
      return `- 字段 ${fieldPath} 取值无效${received}，只允许：${expected.allowedValues.join(" / ")}${refSuffix}`;
    }
    if (issue.rule === "type" && expected?.type !== undefined) {
      const want = Array.isArray(expected.type) ? expected.type.join(" 或 ") : String(expected.type);
      return `- 字段 ${fieldPath} 期望类型 ${want}${received}${refSuffix}`;
    }
    if (issue.rule === "maximum" && expected?.limit !== undefined) {
      return `- 字段 ${fieldPath} 超出上限（最大允许 ${String(expected.limit)}）${refSuffix}`;
    }
    if (issue.rule === "minimum" && expected?.limit !== undefined) {
      return `- 字段 ${fieldPath} 低于下限（最小允许 ${String(expected.limit)}）${refSuffix}`;
    }
    return `- 字段 ${fieldPath}（${issue.rule}${received}）：${issue.message}${refSuffix}`;
  });
  return lines.join("\n");
}
