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
  findDuplicateInstanceIds,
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

/** Framer can list a node it can no longer load. Treat that as unknown. */
const NOT_LOADED = Symbol("not loaded");

const parentOf = async (instance: ComponentInstanceNode): Promise<unknown> => {
  try {
    return await instance.getParent();
  } catch {
    return NOT_LOADED;
  }
};

const pageIdOf = async (
  instance: ComponentInstanceNode
): Promise<string | null> => {
  try {
    return await instance.getPluginData(STRUCTURED_DATA_PAGE_KEY);
  } catch {
    return null;
  }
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

/** Page id -> the StructuredData instance the plugin placed on it. */
export const findPageInstances = async (
  insertUrl: string | null
): Promise<Map<string, ComponentInstanceNode>> => {
  const instances = await framer.getNodesWithType("ComponentInstanceNode");
  const tagged = instances.filter((instance) =>
    isStructuredDataInstance(instance, insertUrl)
  );
  // A layer with no parent is not on any page, so Framer never publishes it.
  // Leave it out, so its page shows "Missing" and Apply places it again.
  const parents = await Promise.all(tagged.map(parentOf));
  const ours = tagged.filter(
    (_, index) => parents[index] !== null && parents[index] !== NOT_LOADED
  );
  const pageIds = await Promise.all(ours.map(pageIdOf));
  const byPage = new Map<string, ComponentInstanceNode>();
  for (const [index, instance] of ours.entries()) {
    const pageId = pageIds[index];
    if (pageId && !byPage.has(pageId)) {
      byPage.set(pageId, instance);
    }
  }
  return byPage;
};

/** Deletes plugin layers that sit on no page. Returns how many it removed. */
export const removeLooseInstances = async (
  insertUrl: string | null
): Promise<number> => {
  const instances = await framer.getNodesWithType("ComponentInstanceNode");
  const tagged = instances.filter((instance) =>
    isStructuredDataInstance(instance, insertUrl)
  );
  const parents = await Promise.all(tagged.map(parentOf));
  // Only a node Framer loaded and found without a parent is loose. A node it
  // could not load is skipped, never deleted.
  const loose = tagged.filter((_, index) => parents[index] === null);
  return await removeEach(loose.map((instance) => instance.id));
};

/**
 * Deletes extra plugin layers, so each page keeps exactly one. Returns how
 * many it removed.
 */
export const removeDuplicateInstances = async (
  insertUrl: string | null
): Promise<number> => {
  const instances = await framer.getNodesWithType("ComponentInstanceNode");
  const tagged = instances.filter((instance) =>
    isStructuredDataInstance(instance, insertUrl)
  );
  const pageIds = await Promise.all(tagged.map(pageIdOf));
  const duplicates = findDuplicateInstanceIds(
    tagged.map((instance, index) => ({
      id: instance.id,
      pageId: pageIds[index] ?? null,
    }))
  );
  return await removeEach(duplicates);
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
  await first.setPluginData(STRUCTURED_DATA_PAGE_KEY, pageId);
  return first;
};

/** For a page already done: remove extra copies beside its layer. */
export const tidyPage = async (
  existing: ComponentInstanceNode,
  insertUrl: string | null,
  json: string,
  pageId: string
): Promise<void> => {
  const parent = await parentOf(existing);
  if (parent && parent !== NOT_LOADED && isFrameNode(parent)) {
    await keepOneIn(parent, insertUrl, json, pageId);
  }
};

export const applyToPage = async ({
  existing,
  insertUrl,
  json,
  page,
}: {
  existing: ComponentInstanceNode | undefined;
  insertUrl: string;
  json: string;
  page: WebPageNode;
}): Promise<"added" | "updated"> => {
  if (existing) {
    await existing.setAttributes({ controls: { json } });
    // Clear any extra copies sitting in the same page frame.
    const parent = await parentOf(existing);
    if (parent && parent !== NOT_LOADED && isFrameNode(parent)) {
      await keepOneIn(parent, insertUrl, json, page.id);
    }
    return "updated";
  }
  // Framer only resolves a parent on the page that is open, so open it first.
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
  await instance.setPluginData(STRUCTURED_DATA_PAGE_KEY, page.id);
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
