import ts from "typescript";
import { resolve } from "node:path";

// Generate the CLI contract from the same discriminated union as the desktop.
// Never infer a new route by translating arbitrary input into an RPC name.
export function commandSchemas(root) {
  const file = resolve(root, "packages/shared/src/rpc.ts");
  const program = ts.createProgram([file], {
    strict: true, target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext,
    allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true, types: [],
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  const declaration = source.statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === "FlowCommand");
  const commands = checker.getTypeAtLocation(declaration);
  const flags = ts.TypeFlags;
  const build = (type, depth = 0) => {
    if (depth > 30) throw new Error("Recursive CLI type: " + checker.typeToString(type));
    if (type.flags & flags.Boolean) return { type: "boolean" };
    if (type.isUnion()) {
      const choices = type.types.filter(t => !(t.flags & flags.Undefined));
      if (choices.every(t => t.isStringLiteral())) return { type: "string", enum: choices.map(t => t.value) };
      if (choices.every(t => t.flags & flags.BooleanLiteral) && choices.length === 2) return { type: "boolean" };
      const schemas = choices.map(t => build(t, depth + 1));
      return schemas.length === 1 ? schemas[0] : { anyOf: schemas };
    }
    if (type.flags & flags.Unknown) return {};
    if (type.flags & flags.Null) return { type: "null" };
    if (type.flags & flags.BooleanLiteral) return { type: "boolean", const: type.intrinsicName === "true" };
    if (type.isLiteral()) return { type: typeof type.value, const: type.value };
    if (type.flags & flags.StringLike) return { type: "string" };
    if (type.flags & flags.NumberLike) return { type: "number" };
    if (checker.isTupleType(type)) {
      const items = checker.getTypeArguments(type).map(t => build(t, depth + 1));
      return { type: "array", items, minItems: items.length, maxItems: items.length };
    }
    if (checker.isArrayType(type)) return { type: "array", items: build(checker.getTypeArguments(type)[0], depth + 1) };
    if (!(type.flags & flags.Object || type.isIntersection()))
      throw new Error("Unsupported CLI type: " + checker.typeToString(type));
    const required = [], properties = {};
    for (const p of type.getProperties()) {
      if (!(p.flags & ts.SymbolFlags.Optional)) required.push(p.name);
      properties[p.name] = build(checker.getTypeOfSymbolAtLocation(p, declaration), depth + 1);
    }
    const index = type.getStringIndexType();
    return { type: "object", properties, required, additionalProperties: index ? build(index, depth + 1) : false };
  };
  const result = {};
  for (const command of commands.types) {
    const schema = build(command);
    const name = schema.properties.type.const;
    if (!name || Object.hasOwn(result, name)) throw new Error("Invalid or duplicate FlowCommand " + name);
    result[name] = schema;
  }
  return result;
}
