import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

type DurableModule = typeof import('@earendil-works/pi-durable');
type DurableOptions = Parameters<DurableModule['Harness']['open']>[1];
type SubmissionId = Parameters<Awaited<ReturnType<DurableModule['Harness']['open']>>['submission']>[0];

const openLibraries = new Set<string>();
export const durableLibraryOpen = (file: string) => openLibraries.has(file);

/** Job host ownership must be established before opening a library. */
export async function openDurableRuntime(
  file: string,
  options: Omit<DurableOptions, 'readOnly'>,
  mode: 'create' | 'inspect' | 'resume',
) {
  const path = join(await realpath(dirname(file)), basename(file));
  if (openLibraries.has(path)) throw new Error('Durable library is already open in this process');
  openLibraries.add(path);
  try {
    if (mode !== 'create' && !(await stat(path)).isFile()) {
      throw new Error('Durable library is not a regular file');
    }
    const [{ Harness, ROOT_CONVERSATION_ID }, { openNodeSqliteStorage }, { BACKGROUND_CONTEXT: context }] =
      await Promise.all([
        import('@earendil-works/pi-durable'),
        import('@earendil-works/pi-durable/storage/sqlite/node'),
        import('@earendil-works/chord/context'),
      ]);
    // SQLite may need to process a WAL left by the previous process.
    const storage = await openNodeSqliteStorage(path);
    const harness = await Harness.open(storage, { ...options, readOnly: mode === 'inspect' }, context)
      .catch(async error => {
        await storage.close(context);
        throw error;
      });

    let closing: Promise<void> | undefined;
    async function submission(id: SubmissionId) {
      const record = await harness.submission(id, context);
      if (!record) throw new Error('Durable submission is missing');
      return record;
    }

    return {
      async submit(prompt: string, requestId: string, model: { provider: string; modelId: string }) {
        if (mode === 'inspect') throw new Error('Inspection cannot submit');
        const root = await harness.root(context, { agent: { model } });
        return (await root.submit({ type: 'input', content: prompt, requestId }, context)).id;
      },
      find(requestId: string) {
        return storage.submissionByRequest(ROOT_CONVERSATION_ID, requestId, context);
      },
      async answer(id: SubmissionId) {
        const record = await (await submission(id)).status(context);
        if (record.status !== 'done' || record.type !== 'input') return { settled: record };
        return { settled: record, answer: await storage.entry(record.conversationId, record.answer, context) };
      },
      async abort(id: SubmissionId) {
        if (mode === 'inspect') throw new Error('Inspection cannot abort submissions');
        await (await submission(id)).abort(context);
      },
      async inspect(id: SubmissionId) {
        return (await submission(id)).status(context);
      },
      async wait(id: SubmissionId) {
        if (mode === 'inspect') throw new Error('Inspection must not start scheduling');
        const record = await submission(id);
        if (mode === 'resume') harness.resume();
        const settled = await record.wait(context);
        if (settled.status !== 'done' || settled.type !== 'input') return { settled };
        const answer = await storage.entry(settled.conversationId, settled.answer, context);
        return { settled, answer };
      },
      close() {
        return closing ??= harness.close(context).then(() => { openLibraries.delete(path); });
      },
    };
  } catch (error) {
    openLibraries.delete(path);
    throw error;
  }
}
