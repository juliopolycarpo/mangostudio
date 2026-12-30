import type { Migration } from 'kysely/migration';

/**
 * Indexes the two columns that `/uploads/*` and `/images/*` look a file's owner up by.
 *
 * Both routes ask who owns the file on every request, so a page of images asks once per
 * image, on the hub's only database connection. Without an index each question scanned the
 * whole table.
 */
export const storedFileLookupIndexes: Migration = {
  async up(db): Promise<void> {
    await db.schema
      .createIndex('idx_chat_attachments_relative_path')
      .ifNotExists()
      .on('chat_attachments')
      .column('relativePath')
      .execute();
    await db.schema
      .createIndex('idx_generated_images_image_url')
      .ifNotExists()
      .on('generated_images')
      .column('imageUrl')
      .execute();
  },

  async down(db): Promise<void> {
    await db.schema.dropIndex('idx_generated_images_image_url').ifExists().execute();
    await db.schema.dropIndex('idx_chat_attachments_relative_path').ifExists().execute();
  },
};
