import assert from "node:assert/strict";
import { toSnakeCase } from "drizzle-orm/casing";
import { getTableConfig } from "drizzle-orm/pg-core";
import { escapeIdentifier, type Client } from "pg";
import * as onchain from "../../packages/indexer/ponder.schema.js";

// Use the actual Ponder column and index declarations in the consumer fixture
// so PostgreSQL's plan reflects the indexes available in a real generation.
export async function createChainTables(ponder: Client, schema: string): Promise<void> {
  const namespace = escapeIdentifier(schema);
  await ponder.query(`CREATE SCHEMA ${namespace}`);
  for (const table of Object.values(onchain)) {
    const { columns, name, primaryKeys, indexes } = getTableConfig(table);
    const relation = `${namespace}.${escapeIdentifier(name)}`;
    const columnName = (column: { name: string }) => escapeIdentifier(toSnakeCase(column.name));
    const fields = columns.map(
      (column) => `${columnName(column)} ${column.getSQLType()}${column.notNull ? " NOT NULL" : ""}`,
    );
    for (const key of primaryKeys) fields.push(`PRIMARY KEY (${key.columns.map(columnName).join(",")})`);
    await ponder.query(`CREATE TABLE ${relation} (${fields.join(",")})`);
    for (const { config } of indexes) {
      const keys = config.columns.map((column) => {
        assert("name" in column && typeof column.name === "string");
        return escapeIdentifier(toSnakeCase(column.name));
      });
      assert(config.name);
      await ponder.query(
        `CREATE ${config.unique ? "UNIQUE" : ""} INDEX ${escapeIdentifier(config.name)} ON ${relation} (${keys.join(",")})`,
      );
    }
  }
}
