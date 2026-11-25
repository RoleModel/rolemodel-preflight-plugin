/**
 * Framer calls that put the StructuredData component on pages. The rules
 * (what counts as done, which file is ours) live in structured-data-component.
 */
import { framer, isComponentInstanceNode, isFrameNode } from "@framer/plugin";
import type {
  CodeFile,
  ComponentInstanceNode,
  FrameNode,
  WebPageNode,
} from "@framer/plugin";

import { faqsFromAccordionItems } from "./schema";
import type { FaqEntry } from "./schema";
import {
  STRUCTURED_DATA_FILE_NAME,
  STRUCTURED_DATA_INSTANCE_ATTRIBUTES,
  STRUCTURED_DATA_PAGE_KEY,
  STRUCTURED_DATA_SOURCE,
  isStructuredDataFile,
  isStructuredDataInstance,
  shouldUpdateFile,
} from "./structured-data-component";

/** Exports appear once Framer has compiled a new file, which takes a moment. */
const EXPORT_POLL_ATTEMPTS = 20;
const EXPORT_POLL_MS = 250;

const wait = (ms: number): Promise<void> =>
  // A timer has no promise API in the browser; this is the one wrapper.
  // oxlint-disable-next-line promise/avoid-new
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const componentInsertUrl = (file: CodeFile): string | null => {
  for (const entry of file.exports) {
    if (entry.type === "component") {
      return entry.insertURL;
    }
  }
  return null;
};

export const findStructuredDataFile = async (): Promise<CodeFile | null> => {
  const files = await framer.getCodeFiles();
  return files.find((file) => isStructuredDataFile(file)) ?? null;
};

export const readInsertUrl = (file: CodeFile | null): string | null =>
  file ? componentInsertUrl(file) : null;

const waitForInsertUrl = async (file: CodeFile): Promise<string> => {
  let current: CodeFile | null = file;
  for (let attempt = 0; attempt < EXPORT_POLL_ATTEMPTS; attempt += 1) {
    const url = current ? componentInsertUrl(current) : null;
    if (url) {
      return url;
    }
    // Polling one file, one call at a time, on purpose.
    // oxlint-disable-next-line eslint/no-await-in-loop
    await wait(EXPORT_POLL_MS);
    // oxlint-disable-next-line eslint/no-await-in-loop
    current = await framer.getCodeFile(file.id);
  }
  throw new Error(
    `${STRUCTURED_DATA_FILE_NAME} has no component export yet. Open it in Framer, check it compiles, then try again.`
  );
};

/** Creates the code file if needed, updates a stale generated one. */
export const ensureStructuredDataFile = async (): Promise<{
  created: boolean;
  insertUrl: string;
}> => {
  const existing = await findStructuredDataFile();
  if (!existing) {
    const file = await framer.createCodeFile(
      STRUCTURED_DATA_FILE_NAME,
      STRUCTURED_DATA_SOURCE
    );
    return { created: true, insertUrl: await waitForInsertUrl(file) };
  }
  const file = shouldUpdateFile(existing)
    ? await existing.setFileContent(STRUCTURED_DATA_SOURCE)
    : existing;
  return { created: false, insertUrl: await waitForInsertUrl(file) };
};

/** Removes nodes one at a time and skips any Framer can no longer find. */
const removeEach = async (ids: readonly string[]): Promise<number> => {
  let removed = 0;
  for (const id of ids) {
    try {
      // One at a time on purpose, so one missing node does not stop the rest.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await framer.removeNode(id);
      removed += 1;
    } catch {
      // Already gone or not loadable: nothing to remove.
    }
  }
  return removed;
};

const PARENT_RETRIES = 6;
const PARENT_RETRY_MS = 500;

/** The frame that holds the page's layers: the primary breakpoint. */
const findPageRoot = async (page: WebPageNode): Promise<FrameNode> => {
  const children = await page.getChildren();
  const frames = children.filter((child) => isFrameNode(child));
  const root =
    frames.find((frame) => frame.isPrimaryBreakpoint) ??
    frames.find((frame) => frame.isBreakpoint) ??
    frames[0];
  if (!root) {
    throw new Error("the page has no top-level frame");
  }
  return root;
};

/** `parentId` exists at runtime but is missing from the public type. */
type AddInstanceOptions = Parameters<typeof framer.addComponentInstance>[0] & {
  parentId?: string;
};

/** Our StructuredData layers placed directly in this page frame. */
const ownInstancesIn = async (
  root: FrameNode,
  insertUrl: string | null
): Promise<ComponentInstanceNode[]> => {
  try {
    const children = await root.getChildren();
    return children.filter(
      (child): child is ComponentInstanceNode =>
        isComponentInstanceNode(child) &&
        isStructuredDataInstance(child, insertUrl)
    );
  } catch {
    return [];
  }
};

/**
 * Our StructuredData layers in the page's frame. Reads only the page tree and
 * the layers' controls, which Framer serves for every page, open or not.
 * (Plugin data and parents load only on the open page, so they are not used
 * here.) Returns an empty list when the page cannot be read.
 */
export const readPageLayers = async (
  page: WebPageNode,
  insertUrl: string | null
): Promise<ComponentInstanceNode[]> => {
  try {
    return await ownInstancesIn(await findPageRoot(page), insertUrl);
  } catch {
    return [];
  }
};

/** Tags the layer with its page id. A tag that fails is not an error. */
const tagPage = async (
  instance: ComponentInstanceNode,
  pageId: string
): Promise<void> => {
  try {
    await instance.setPluginData(STRUCTURED_DATA_PAGE_KEY, pageId);
  } catch {
    // The tag is only a hint; the page tree is what counts.
  }
};

/**
 * Keeps one StructuredData layer in the page frame, removes the rest, and
 * writes the page's JSON and tag on the one kept. Returns it, or null when
 * the frame has none.
 */
const keepOneIn = async (
  root: FrameNode,
  insertUrl: string | null,
  json: string,
  pageId: string
): Promise<ComponentInstanceNode | null> => {
  const ours = await ownInstancesIn(root, insertUrl);
  const [first, ...extra] = ours;
  if (!first) {
    return null;
  }
  await removeEach(extra.map((instance) => instance.id));
  await first.setAttributes({ controls: { json } });
  await tagPage(first, pageId);
  return first;
};

/**
 * Writes the page's JSON into its one StructuredData layer, adding the layer
 * when the page frame has none and removing any extra copies.
 */
export const applyToPage = async ({
  insertUrl,
  json,
  page,
}: {
  insertUrl: string;
  json: string;
  page: WebPageNode;
}): Promise<"added" | "updated"> => {
  // Framer only loads a layer (to edit, remove or tag it) on the page that is
  // open, so open the page before any change.
  await framer.navigateTo(page.id, { select: false, zoomIntoView: false });
  const root = await findPageRoot(page);
  // The site-wide search can miss a layer on a page that was not loaded.
  // Look in the page frame itself before adding one.
  if (await keepOneIn(root, insertUrl, json, page.id)) {
    return "updated";
  }
  const attributes = {
    ...STRUCTURED_DATA_INSTANCE_ATTRIBUTES,
    controls: { json },
  };
  const options: AddInstanceOptions = {
    attributes,
    parentId: root.id,
    url: insertUrl,
  };
  // The page loads after navigateTo returns, so Framer can briefly say the
  // parent does not exist. Wait and try again. Never add without a parent:
  // a layer with no parent is not published.
  let instance: Awaited<ReturnType<typeof framer.addComponentInstance>> | null =
    null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < PARENT_RETRIES && !instance; attempt += 1) {
    // A failed attempt can still have created the layer. Reuse it rather than
    // adding another copy on the retry.
    if (attempt > 0) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const made = await keepOneIn(root, insertUrl, json, page.id);
      if (made) {
        return "added";
      }
    }
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop
      instance = await framer.addComponentInstance(options);
    } catch (addError) {
      lastError = addError;
      // oxlint-disable-next-line eslint/no-await-in-loop
      await wait(PARENT_RETRY_MS);
    }
  }
  if (!instance) {
    throw lastError instanceof Error
      ? lastError
      : new Error("Framer could not find the page frame");
  }
  if (!isComponentInstanceNode(instance)) {
    throw new Error("Framer did not return a component instance");
  }
  // Older builds ignore parentId and drop the layer on the canvas root.
  const parent = await instance.getParent().catch(() => null);
  if (parent?.id !== root.id) {
    await framer.setParent(instance.id, root.id).catch(() => null);
    const moved = await instance.getParent().catch(() => null);
    if (moved?.id !== root.id) {
      await framer.removeNode(instance.id);
      throw new Error("the layer could not be placed inside the page frame");
    }
  }
  await tagPage(instance, page.id);
  // Last guard: if anything above raced, leave exactly one copy.
  await keepOneIn(root, insertUrl, json, page.id);
  return "added";
};

/**
 * FAQ questions from AccordionGroup instances on the page's primary
 * breakpoint. Any instance whose controls hold an `accordionItems` list
 * counts. Returns an empty list when the page cannot be read.
 */
export const readPageFaqs = async (page: WebPageNode): Promise<FaqEntry[]> => {
  try {
    const root = await findPageRoot(page);
    const instances = await root.getNodesWithType("ComponentInstanceNode");
    const items: { title?: unknown; content?: unknown }[] = [];
    for (const instance of instances) {
      const list = (instance.controls as Record<string, unknown>)
        .accordionItems;
      if (Array.isArray(list)) {
        items.push(...(list as { title?: unknown; content?: unknown }[]));
      }
    }
    return faqsFromAccordionItems(items);
  } catch {
    return [];
  }
};
