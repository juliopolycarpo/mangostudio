import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';

/**
 * `generate_image` had a default limit of 30 seconds for a whole call, too short for the images
 * one call may ask for. Saving any setting of a tool stores all of them, so an account that only
 * picked an image model also holds that 30 and would keep it after the default went up. Removing
 * the stored 30 lets the new default apply; every other value was typed by somebody and stays.
 * It runs once, so a 30 saved afterwards is a choice and is kept.
 */
export const forgetDefaultImageTimeout: Migration = {
  async up(db): Promise<void> {
    // CASE, not AND: SQLite may evaluate AND terms in any order, and `json_extract` throws on
    // a row whose JSON is damaged.
    await sql`
      UPDATE user_tool_settings
      SET parametersJson = json_remove(parametersJson, '$.timeoutSeconds')
      WHERE toolName = 'generate_image'
        AND CASE
          WHEN json_valid(parametersJson)
          THEN json_extract(parametersJson, '$.timeoutSeconds') = 30
          ELSE 0
        END
    `.execute(db);
  },

  async down(): Promise<void> {
    // A row without the value reads as the default of whichever version opens it.
  },
};
