import pg from "pg";

export class ToolError extends Error {}

export function safeToolMessage(error: unknown): string {
  if (error instanceof ToolError) return error.message;
  if (error instanceof pg.DatabaseError) {
    switch (error.code) {
      case "25006": return "PostgreSQL rejected the operation in a read-only transaction.";
      case "42501": return "The database role does not have permission for this operation.";
      case "57014": return "PostgreSQL canceled the statement or its timeout expired.";
      case "42601": return "PostgreSQL rejected the SQL syntax.";
      case "42P01": return "A referenced relation was not found. Check the name and schema.";
      case "42703": return "A referenced column was not found.";
      case "42883": return "A referenced function or operator was not found for these argument types.";
      case "22P02": return "A value could not be converted to the requested PostgreSQL type.";
      case "23502":
      case "23503":
      case "23505":
      case "23514": return "The operation violated a database constraint.";
      case "28P01":
      case "28000": return "Database authentication failed. Check the server configuration.";
    }
  }
  return "The database operation failed. Check the connection, permissions, or query.";
}
