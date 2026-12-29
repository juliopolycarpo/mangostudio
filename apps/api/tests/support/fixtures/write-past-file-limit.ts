/**
 * Child of `runPastFileLimit`: stores a file larger than its own file-size limit, so the write
 * stops halfway as it does on a full disk. Prints the error code.
 */

import { loadConfigForTest } from '../../../src/lib/config';
import { writePrivateFile } from '../../../src/lib/private-files';
import { storeChatAttachment } from '../../../src/modules/attachments/application/store-chat-attachment';

const [store, dir] = process.argv.slice(2) as [string, string];
const data = new Uint8Array(1024 * 1024);

try {
  if (store === 'attachment') {
    loadConfigForTest({ uploads: { dir } });
    await storeChatAttachment(
      {
        data,
        mimeType: 'text/plain',
        originalName: 'big.txt',
        extension: 'txt',
        kind: 'text',
      },
      // The file fails first, so no row is ever written.
      { db: undefined as never, userId: 'user', chatId: 'chat', chatTitle: 'Chat' }
    );
  } else {
    await writePrivateFile(`${dir}/big.bin`, data);
  }
  process.stdout.write('written\n');
} catch (error) {
  process.stdout.write(`${(error as NodeJS.ErrnoException).code}\n`);
}
