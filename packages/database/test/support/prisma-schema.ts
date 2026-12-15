/**
 * A small, STRICT parser for prisma/schema.prisma, used by the schema drift
 * test. It turns the Prisma data model into the database structure Prisma
 * Migrate would create (tables, columns, enums, keys, indexes, foreign keys,
 * with Prisma's default naming), so the hand-written migration can be compared
 * against it without the Prisma schema engine.
 *
 * Strict means: any construct it does not understand is an error, never
 * silently ignored. If you use a new Prisma feature, teach the parser.
 */

export interface ExpectedColumn {
  readonly name: string;
  /** As printed by PostgreSQL's format_type(). */
  readonly type: string;
  readonly nullable: boolean;
  readonly default: ExpectedDefault;
}

export type ExpectedDefault =
  | { readonly kind: 'none' }
  | { readonly kind: 'now' }
  | { readonly kind: 'literal'; readonly sql: string }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'enum'; readonly value: string; readonly enumName: string };

export interface ExpectedIndex {
  readonly name: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
  /** Normalised predicate of a partial index, or null. */
  readonly predicate: string | null;
}

export interface ExpectedForeignKey {
  readonly name: string;
  readonly columns: readonly string[];
  readonly referencedTable: string;
  readonly referencedColumns: readonly string[];
  readonly onDelete: string;
  readonly onUpdate: string;
}

export interface ExpectedTable {
  readonly model: string;
  readonly name: string;
  readonly columns: readonly ExpectedColumn[];
  readonly primaryKey: { readonly name: string; readonly columns: readonly string[] };
  readonly indexes: readonly ExpectedIndex[];
  readonly foreignKeys: readonly ExpectedForeignKey[];
}

export interface ExpectedEnum {
  readonly prismaName: string;
  readonly name: string;
  readonly values: readonly string[];
}

export interface ExpectedSchema {
  readonly enums: readonly ExpectedEnum[];
  readonly tables: readonly ExpectedTable[];
  readonly previewFeatures: readonly string[];
}

const SCALARS: Record<string, string> = {
  String: 'text',
  Int: 'integer',
  BigInt: 'bigint',
  Boolean: 'boolean',
  Float: 'double precision',
  Json: 'jsonb',
  DateTime: 'timestamp(3) without time zone',
};

const NATIVE_TYPES: Record<string, (argument: string | undefined) => string> = {
  Uuid: () => 'uuid',
  Char: (n) => `character(${n ?? '1'})`,
  VarChar: (n) => (n === undefined ? 'character varying' : `character varying(${n})`),
  Timestamptz: (n) => `timestamp(${n ?? '6'}) with time zone`,
  Date: () => 'date',
};

interface RawBlock {
  readonly kind: 'enum' | 'model' | 'generator' | 'datasource';
  readonly name: string;
  readonly lines: readonly string[];
}

interface RawField {
  readonly name: string;
  readonly type: string;
  readonly optional: boolean;
  readonly list: boolean;
  readonly attributes: readonly RawAttribute[];
}

interface RawAttribute {
  readonly name: string;
  readonly argument: string | undefined;
}

class SchemaParseError extends Error {
  constructor(message: string) {
    super(`schema.prisma: ${message}`);
    this.name = 'SchemaParseError';
  }
}

/** Removes `//` and `///` comments, leaving string literals intact. */
function stripComment(line: string): string {
  let inString = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"' && line[index - 1] !== '\\') inString = !inString;
    if (!inString && char === '/' && line[index + 1] === '/') return line.slice(0, index);
  }
  return line;
}

function readBlocks(source: string): RawBlock[] {
  const blocks: RawBlock[] = [];
  let current: { kind: RawBlock['kind']; name: string; lines: string[] } | undefined;

  for (const rawLine of source.split('\n')) {
    const line = stripComment(rawLine).trim();
    if (line === '') continue;

    if (current === undefined) {
      const header = /^(enum|model|generator|datasource)\s+(\w+)\s*\{$/.exec(line);
      if (!header) throw new SchemaParseError(`unexpected line outside a block: ${line}`);
      current = { kind: header[1] as RawBlock['kind'], name: header[2] ?? '', lines: [] };
    } else if (line === '}') {
      blocks.push(current);
      current = undefined;
    } else {
      current.lines.push(line);
    }
  }
  if (current !== undefined) throw new SchemaParseError(`block ${current.name} is not closed`);
  return blocks;
}

/** Splits `@a @b(x, y(z)) @c` into attributes, respecting parentheses and strings. */
function readAttributes(text: string): RawAttribute[] {
  const attributes: RawAttribute[] = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index] ?? '')) {
      index += 1;
      continue;
    }
    if (text[index] !== '@')
      throw new SchemaParseError(`expected an attribute at: ${text.slice(index)}`);
    const nameMatch = /^@{1,2}[\w.]+/.exec(text.slice(index));
    if (!nameMatch) throw new SchemaParseError(`malformed attribute at: ${text.slice(index)}`);
    const name = nameMatch[0];
    index += name.length;

    let argument: string | undefined;
    if (text[index] === '(') {
      let depth = 0;
      let inString = false;
      const start = index + 1;
      for (; index < text.length; index += 1) {
        const char = text[index];
        if (char === '"' && text[index - 1] !== '\\') inString = !inString;
        if (inString) continue;
        if (char === '(') depth += 1;
        if (char === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (depth !== 0) throw new SchemaParseError(`unbalanced parentheses in: ${text}`);
      argument = text.slice(start, index);
      index += 1;
    }
    attributes.push({ name, argument });
  }
  return attributes;
}

function readField(line: string): RawField {
  const match = /^(\w+)\s+(\w+)(\?|\[\])?\s*(.*)$/.exec(line);
  if (!match) throw new SchemaParseError(`cannot parse field: ${line}`);
  return {
    name: match[1] ?? '',
    type: match[2] ?? '',
    optional: match[3] === '?',
    list: match[3] === '[]',
    attributes: readAttributes(match[4] ?? ''),
  };
}

function unquote(value: string): string {
  const match = /^"((?:[^"\\]|\\.)*)"$/.exec(value.trim());
  if (!match) throw new SchemaParseError(`expected a string literal, got: ${value}`);
  return (match[1] ?? '').replace(/\\"/g, '"');
}

function readList(value: string): string[] {
  const match = /^\[(.*)\]$/.exec(value.trim());
  if (!match) throw new SchemaParseError(`expected a list, got: ${value}`);
  return (match[1] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/** Splits `a: [x, y], b: raw("p, q")` on top-level commas. */
function splitArguments(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' && text[index - 1] !== '\\') inString = !inString;
    if (inString) continue;
    if (char === '(' || char === '[') depth += 1;
    if (char === ')' || char === ']') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = text.slice(start).trim();
  if (last !== '') parts.push(last);
  return parts;
}

function namedArguments(text: string, positional: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const part of splitArguments(text)) {
    const named = /^(\w+)\s*:\s*([\s\S]+)$/.exec(part);
    if (named) result.set(named[1] ?? '', (named[2] ?? '').trim());
    else if (!result.has(positional)) result.set(positional, part);
    else throw new SchemaParseError(`unexpected positional argument: ${part}`);
  }
  return result;
}

/** Normalises an index predicate so the Prisma `raw(...)` text and pg_get_expr() compare equal. */
export function normalisePredicate(sql: string): string {
  return sql
    .replace(/::"?[a-z_]+"?/gi, '')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const REFERENTIAL_ACTIONS: Record<string, string> = {
  Restrict: 'RESTRICT',
  Cascade: 'CASCADE',
  NoAction: 'NO ACTION',
  SetNull: 'SET NULL',
  SetDefault: 'SET DEFAULT',
};

export function parsePrismaSchema(source: string): ExpectedSchema {
  const blocks = readBlocks(source);

  const enums: ExpectedEnum[] = [];
  for (const block of blocks.filter((candidate) => candidate.kind === 'enum')) {
    let mapped = block.name;
    const values: string[] = [];
    for (const line of block.lines) {
      if (line.startsWith('@@map')) mapped = unquote(readAttributes(line)[0]?.argument ?? '');
      else if (/^\w+$/.test(line)) values.push(line);
      else throw new SchemaParseError(`cannot parse enum value in ${block.name}: ${line}`);
    }
    enums.push({ prismaName: block.name, name: mapped, values });
  }
  const enumByPrismaName = new Map(enums.map((entry) => [entry.prismaName, entry]));

  const generator = blocks.find((block) => block.kind === 'generator');
  const previewLine = generator?.lines.find((line) => line.startsWith('previewFeatures'));
  const previewFeatures = previewLine ? readList(previewLine.split('=')[1] ?? '').map(unquote) : [];

  // First pass: fields, table names and column names of every model.
  const models = blocks
    .filter((block) => block.kind === 'model')
    .map((block) => {
      const fields = block.lines.filter((line) => !line.startsWith('@@')).map(readField);
      const blockAttributes = block.lines
        .filter((line) => line.startsWith('@@'))
        .flatMap(readAttributes);
      const mapAttribute = blockAttributes.find((attribute) => attribute.name === '@@map');
      const columnOf = new Map<string, string>();
      for (const field of fields) {
        const map = field.attributes.find((attribute) => attribute.name === '@map');
        columnOf.set(field.name, map ? unquote(map.argument ?? '') : field.name);
      }
      return {
        model: block.name,
        table: mapAttribute ? unquote(mapAttribute.argument ?? '') : block.name,
        fields,
        blockAttributes,
        columnOf,
      };
    });
  const modelByName = new Map(models.map((model) => [model.model, model]));

  const tables: ExpectedTable[] = models.map((model) => {
    const column = (field: string): string => {
      const name = model.columnOf.get(field);
      if (name === undefined) throw new SchemaParseError(`${model.model}: unknown field ${field}`);
      return name;
    };

    const columns: ExpectedColumn[] = [];
    const indexes: ExpectedIndex[] = [];
    const foreignKeys: ExpectedForeignKey[] = [];
    let primaryKeyColumns: string[] | undefined;

    for (const field of model.fields) {
      const isScalar = field.type in SCALARS;
      const enumType = enumByPrismaName.get(field.type);

      if (!isScalar && enumType === undefined) {
        // Relation field.
        const target = modelByName.get(field.type);
        if (target === undefined)
          throw new SchemaParseError(`${model.model}.${field.name}: unknown type ${field.type}`);
        const relation = field.attributes.find((attribute) => attribute.name === '@relation');
        for (const attribute of field.attributes) {
          if (attribute.name !== '@relation') {
            throw new SchemaParseError(
              `${model.model}.${field.name}: unsupported attribute ${attribute.name}`,
            );
          }
        }
        const args = namedArguments(relation?.argument ?? '', 'name');
        const fieldsArgument = args.get('fields');
        if (fieldsArgument === undefined) continue; // back-relation: no column, no constraint
        if (field.list)
          throw new SchemaParseError(`${model.model}.${field.name}: list with fields`);
        const localColumns = readList(fieldsArgument).map(column);
        const referencedColumns = readList(args.get('references') ?? '').map((name) => {
          const mappedName = target.columnOf.get(name);
          if (mappedName === undefined)
            throw new SchemaParseError(`${target.model}: unknown field ${name}`);
          return mappedName;
        });
        const action = (key: 'onDelete' | 'onUpdate'): string => {
          const value = args.get(key);
          if (value === undefined) {
            throw new SchemaParseError(`${model.model}.${field.name}: ${key} must be explicit`);
          }
          const sql = REFERENTIAL_ACTIONS[value];
          if (sql === undefined) throw new SchemaParseError(`unknown referential action ${value}`);
          return sql;
        };
        foreignKeys.push({
          name: `${model.table}_${localColumns.join('_')}_fkey`,
          columns: localColumns,
          referencedTable: target.table,
          referencedColumns,
          onDelete: action('onDelete'),
          onUpdate: action('onUpdate'),
        });
        continue;
      }

      // Lists of an enum are allowed (A-213 B16: a membership's roles); lists of
      // scalars are not, a table is the better shape for those.
      if (field.list && enumType === undefined)
        throw new SchemaParseError(`${model.model}.${field.name}: scalar lists are not supported`);

      let type = enumType?.name ?? SCALARS[field.type] ?? '';
      if (field.list) type = `${type}[]`;
      let defaultValue: ExpectedDefault = { kind: 'none' };
      for (const attribute of field.attributes) {
        if (attribute.name === '@map' || attribute.name === '@updatedAt') continue;
        if (attribute.name === '@id') {
          primaryKeyColumns = [column(field.name)];
        } else if (attribute.name === '@unique') {
          const name = column(field.name);
          indexes.push({
            name: `${model.table}_${name}_key`,
            columns: [name],
            unique: true,
            predicate: null,
          });
        } else if (attribute.name.startsWith('@db.')) {
          const native = NATIVE_TYPES[attribute.name.slice(4)];
          if (native === undefined)
            throw new SchemaParseError(`unsupported native type ${attribute.name}`);
          type = native(attribute.argument);
        } else if (attribute.name === '@default') {
          const value = (attribute.argument ?? '').trim();
          if (/^uuid\(\d*\)$/.test(value) || /^cuid\(\d*\)$/.test(value)) {
            defaultValue = { kind: 'none' }; // generated by the client, no database default
          } else if (value === 'now()') {
            defaultValue = { kind: 'now' };
          } else if (/^(true|false|-?\d+)$/.test(value)) {
            defaultValue = { kind: 'literal', sql: value };
          } else if (/^dbgenerated\("'\d{4}-\d{2}-\d{2}'::date"\)$/.test(value)) {
            // A calendar day (A-225): Prisma has no literal for a DATE, so the SQL is spelled out.
            defaultValue = { kind: 'literal', sql: value.slice('dbgenerated("'.length, -2) };
          } else if (value.startsWith('"')) {
            defaultValue = { kind: 'string', value: unquote(value) };
          } else if (enumType?.values.includes(value) === true) {
            defaultValue = { kind: 'enum', value, enumName: enumType.name };
          } else {
            throw new SchemaParseError(
              `${model.model}.${field.name}: unsupported default ${value}`,
            );
          }
        } else {
          throw new SchemaParseError(
            `${model.model}.${field.name}: unsupported attribute ${attribute.name}`,
          );
        }
      }
      columns.push({
        name: column(field.name),
        type,
        nullable: field.optional,
        default: defaultValue,
      });
    }

    for (const attribute of model.blockAttributes) {
      if (attribute.name === '@@map') continue;
      const args = namedArguments(attribute.argument ?? '', 'fields');
      const indexColumns = readList(args.get('fields') ?? '').map(column);
      for (const key of args.keys()) {
        if (!['fields', 'where', 'map'].includes(key)) {
          throw new SchemaParseError(
            `${model.model}: unsupported ${attribute.name} argument ${key}`,
          );
        }
      }
      if (attribute.name === '@@id') {
        primaryKeyColumns = indexColumns;
        continue;
      }
      if (attribute.name !== '@@unique' && attribute.name !== '@@index') {
        throw new SchemaParseError(`${model.model}: unsupported block attribute ${attribute.name}`);
      }
      const unique = attribute.name === '@@unique';
      const where = args.get('where');
      let predicate: string | null = null;
      if (where !== undefined) {
        const raw = /^raw\(([\s\S]+)\)$/.exec(where);
        if (!raw) throw new SchemaParseError(`${model.model}: only where: raw("...") is supported`);
        predicate = normalisePredicate(unquote(raw[1] ?? ''));
      }
      const explicitName = args.get('map');
      indexes.push({
        name:
          explicitName === undefined
            ? `${model.table}_${indexColumns.join('_')}_${unique ? 'key' : 'idx'}`
            : unquote(explicitName),
        columns: indexColumns,
        unique,
        predicate,
      });
    }

    if (primaryKeyColumns === undefined)
      throw new SchemaParseError(`${model.model}: no primary key`);
    return {
      model: model.model,
      name: model.table,
      columns,
      primaryKey: { name: `${model.table}_pkey`, columns: primaryKeyColumns },
      indexes,
      foreignKeys,
    };
  });

  return { enums, tables, previewFeatures };
}
