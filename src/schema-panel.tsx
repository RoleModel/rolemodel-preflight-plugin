import { framer, useIsAllowedTo } from "@framer/plugin";
import React, { useCallback, useMemo, useState } from "react";

import {
  buildCmsFieldValue,
  buildCmsTemplateSnippet,
  buildPageGraph,
  buildSiteWideCustomCode,
  classifyPath,
  estimateSnippetKb,
  serializeGraph,
  titleFromSlug,
  validateGraph,
} from "./lib/schema";
import type {
  PageContent,
  PathGraphEntry,
  SchemaIssue,
  SchemaSiteConfig,
} from "./lib/schema";
import {
  buildPageContentFromCmsItem,
  checkMappingReadiness,
} from "./lib/schema-cms";
import {
  DEFAULT_SCHEMA_CONFIG,
  guessCollectionKind,
  guessFieldId,
  readStoredCollectionMappings,
  readStoredSchemaConfig,
  saveCollectionMappings,
  saveSchemaConfig,
} from "./lib/schema-config";
import type { CollectionSchemaMapping } from "./lib/schema-config";
import {
  applyToPage,
  ensureStructuredDataFile,
  findPageInstances,
  readPageFaqs,
  removeDuplicateInstances,
  tidyPage,
  removeLooseInstances,
  findStructuredDataFile,
  readInsertUrl,
} from "./lib/structured-data-apply";
import {
  PAGE_STATUS_LABELS,
  STRUCTURED_DATA_FILE_NAME,
  buildPageJson,
  countStatuses,
  pageSchemaStatus,
} from "./lib/structured-data-component";
import type { PageSchemaStatus } from "./lib/structured-data-component";

interface FieldOption {
  id: string;
  name: string;
  type: string;
}

interface CollectionRow {
  mapping: CollectionSchemaMapping;
  fields: FieldOption[];
  itemCount: number;
}

interface StaticPageRow {
  nodeId: string;
  path: string;
  title: string;
  graph: PathGraphEntry["graph"];
  /** The `json` control value this page should have. */
  json: string;
  status: PageSchemaStatus;
  issues: SchemaIssue[];
}

interface CmsPreviewRow {
  itemId: string;
  path: string;
  value: string;
  issues: SchemaIssue[];
}

/** Written to — must be a real plain text field. */
const OUTPUT_FIELD_TYPES = ["string"] as const;
/** Read from — rich text is fine, it gets converted to prose. */
const TEXT_FIELD_TYPES = ["string", "formattedText", "richText"] as const;
const BODY_FIELD_TYPES = ["formattedText", "richText", "string"] as const;
const IMAGE_FIELD_TYPES = ["image"] as const;
const DATE_FIELD_TYPES = ["date", "string"] as const;
const PREVIEW_LIMIT = 3;
const COPY_RESET_MS = 2000;
const FAILURE_DETAIL_LIMIT = 3;

const SLUGIFY_PATTERN = /[^a-z0-9]/gu;

const slugify = (value: string): string =>
  value.toLowerCase().replace(SLUGIFY_PATTERN, "");

/**
 * Pick the templated path whose prefix reads like the collection's name
 * ("Case Studies" -> "/case-studies"). Returns "" when nothing matches
 * confidently, so the panel asks rather than mislabels every item's URL.
 */
const matchTemplatePrefix = (
  collectionName: string,
  prefixes: readonly string[]
): string => {
  const target = slugify(collectionName);
  if (!target) {
    return "";
  }
  const matches = prefixes.filter((prefix) => {
    const candidate = slugify(prefix);
    return (
      candidate === target ||
      candidate.includes(target) ||
      target.includes(candidate)
    );
  });
  return matches.length === 1 ? (matches[0] ?? "") : "";
};

/** Framer stores collection page paths as templates: /blog/:slug. */
const prefixFromTemplate = (template: string): string =>
  template.split("/:")[0] ?? "";

const fieldsOfType = (
  fields: readonly FieldOption[],
  allowed: readonly string[]
): FieldOption[] => fields.filter((field) => allowed.includes(field.type));

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const SchemaPanel = () => {
  const canSetCustomCode = useIsAllowedTo("setCustomCode");
  const canUpdateItems = useIsAllowedTo("CollectionItem.setAttributes");
  const canApplyToPages = useIsAllowedTo(
    "createCodeFile",
    "CodeFile.setFileContent",
    "addComponentInstance",
    "setParent",
    "Node.setAttributes",
    "Node.setPluginData"
  );

  const [config, setConfig] = useState<SchemaSiteConfig>(
    readStoredSchemaConfig
  );
  const [collections, setCollections] = useState<CollectionRow[]>([]);
  const [staticPages, setStaticPages] = useState<StaticPageRow[]>([]);
  const [cmsPreview, setCmsPreview] = useState<CmsPreviewRow[]>([]);
  const [showCmsWrite, setShowCmsWrite] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [hasComponentFile, setHasComponentFile] = useState<boolean | null>(
    null
  );

  const siteCustomCode = useMemo(
    () => buildSiteWideCustomCode(config),
    [config]
  );

  const statusCounts = useMemo(
    () => countStatuses(staticPages.map((page) => page.status)),
    [staticPages]
  );

  const snippetKb = useMemo(
    () => estimateSnippetKb(siteCustomCode),
    [siteCustomCode]
  );

  const updateConfig = useCallback(
    (patch: Partial<SchemaSiteConfig>) => {
      // Persist outside the updater — React may invoke updaters twice.
      const next = { ...config, ...patch };
      setConfig(next);
      saveSchemaConfig(next);
    },
    [config]
  );

  const updateMapping = useCallback(
    (collectionId: string, patch: Partial<CollectionSchemaMapping>) => {
      const next = collections.map((row) =>
        row.mapping.collectionId === collectionId
          ? { ...row, mapping: { ...row.mapping, ...patch } }
          : row
      );
      setCollections(next);
      saveCollectionMappings(next.map((row) => row.mapping));
    },
    [collections]
  );

  const copy = useCallback(async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
    } catch {
      setCopied(null);
      setError("Couldn't copy — select the text and copy it manually.");
    }
    setTimeout(() => setCopied(null), COPY_RESET_MS);
  }, []);

  const scan = useCallback(async () => {
    setScanning(true);
    setError(null);
    setStatus(null);
    try {
      const stored = readStoredCollectionMappings();
      const [allCollections, pageNodes, componentFile] = await Promise.all([
        framer.getCollections(),
        framer.getNodesWithType("WebPageNode"),
        findStructuredDataFile(),
      ]);
      const instances = await findPageInstances(readInsertUrl(componentFile));

      // Framer does not link a Collection to the page node that renders it, so
      // collect every templated path and match on name. Ambiguous cases are
      // left blank rather than guessed wrong — the field is editable.
      const templatePrefixes = pageNodes
        .map((page) => page.path ?? "")
        .filter((path) => path.includes("/:"))
        .map(prefixFromTemplate)
        .filter(Boolean);

      // Read every collection up front rather than awaiting inside the loop.
      const loaded = await Promise.all(
        allCollections.map(async (collection) => ({
          collection,
          fields: (await collection.getFields()) as FieldOption[],
          items: await collection.getItems(),
        }))
      );

      const rows: CollectionRow[] = [];
      let cmsPageCount = 0;
      for (const { collection, fields, items } of loaded) {
        const existing = stored.find(
          (entry) => entry.collectionId === collection.id
        );
        const pathPrefix =
          existing?.pathPrefix ??
          matchTemplatePrefix(collection.name, templatePrefixes);
        const mapping: CollectionSchemaMapping = existing ?? {
          bodyFieldId: guessFieldId(fields, "body", BODY_FIELD_TYPES),
          collectionId: collection.id,
          collectionName: collection.name,
          datePublishedFieldId: guessFieldId(fields, "date", DATE_FIELD_TYPES),
          descriptionFieldId: guessFieldId(
            fields,
            "description",
            TEXT_FIELD_TYPES
          ),
          imageFieldId: guessFieldId(fields, "image", IMAGE_FIELD_TYPES),
          kind: guessCollectionKind(collection.name, pathPrefix),
          outputFieldId: guessFieldId(fields, "output", OUTPUT_FIELD_TYPES),
          pathPrefix,
          slugFieldName: "Slug",
          titleFieldId: guessFieldId(fields, "title", TEXT_FIELD_TYPES),
        };
        rows.push({ fields, itemCount: items.length, mapping });

        // CMS items get their data from the collection template snippet,
        // which Framer fills per item on the server. Count them for the status.
        if (mapping.pathPrefix) {
          cmsPageCount += items.length;
        }
      }

      const pages: StaticPageRow[] = [];
      for (const page of pageNodes) {
        const path = page.path ?? "";
        if (!path || path.includes("/:")) {
          continue;
        }
        const segments = path.split("/").filter(Boolean);
        const content: PageContent = {
          path,
          source: "canvas",
          title:
            segments.length > 0
              ? titleFromSlug(segments.at(-1) ?? "")
              : config.organizationName,
        };
        // One page at a time, like the rest of the scan.
        // oxlint-disable-next-line eslint/no-await-in-loop
        const faqs = await readPageFaqs(page);
        if (faqs.length > 0) {
          content.faqs = faqs;
        }
        const graph = buildPageGraph(config, content);
        const json = buildPageJson(graph);
        pages.push({
          graph,
          issues: validateGraph(graph, config),
          json,
          nodeId: page.id,
          path,
          status: pageSchemaStatus(instances.get(page.id)?.controls.json, json),
          title: content.title,
        });
      }
      pages.sort((a, b) => a.path.localeCompare(b.path));

      setCollections(rows);
      setStaticPages(pages);
      setHasComponentFile(componentFile !== null);
      saveCollectionMappings(rows.map((row) => row.mapping));
      setStatus(
        `Found ${pages.length} static page(s) and ${rows.length} collection(s) with ${cmsPageCount} CMS page(s). Nothing was written; this only reads.`
      );
    } catch (scanError) {
      setError(`Scan failed: ${errorMessage(scanError)}`);
    } finally {
      setScanning(false);
    }
  }, [config]);

  const previewCollection = useCallback(
    async (row: CollectionRow) => {
      setBusy(row.mapping.collectionId);
      setError(null);
      try {
        const collections_ = await framer.getCollections();
        const collection = collections_.find(
          (entry) => entry.id === row.mapping.collectionId
        );
        if (!collection) {
          throw new Error("Collection is no longer in the project.");
        }
        const items = await collection.getItems();
        const preview: CmsPreviewRow[] = items
          .slice(0, PREVIEW_LIMIT)
          .map((item) => {
            const content = buildPageContentFromCmsItem({
              item,
              mapping: row.mapping,
            });
            const graph = buildPageGraph(config, content, {
              kind: row.mapping.kind,
            });
            return {
              issues: validateGraph(graph, config),
              itemId: item.id,
              path: content.path,
              value: serializeGraph(graph),
            };
          });
        setCmsPreview(preview);
        setStatus(
          `Previewing ${preview.length} of ${items.length} item(s) from ${row.mapping.collectionName}.`
        );
      } catch (previewError) {
        setError(`Preview failed: ${errorMessage(previewError)}`);
      } finally {
        setBusy(null);
      }
    },
    [config]
  );

  const writeCollection = useCallback(
    async (row: CollectionRow) => {
      const readiness = checkMappingReadiness(row.mapping);
      if (readiness.conflicts.length > 0) {
        setError(
          `Refusing to write: the schema output field is also the ${readiness.conflicts.join(
            " and "
          )} field. Writing would overwrite that content. Pick a dedicated plain text field.`
        );
        return;
      }
      if (!readiness.ready) {
        setError(`Still need: ${readiness.missing.join(", ")}.`);
        return;
      }
      setBusy(row.mapping.collectionId);
      setError(null);
      try {
        const collections_ = await framer.getCollections();
        const collection = collections_.find(
          (entry) => entry.id === row.mapping.collectionId
        );
        if (!collection) {
          throw new Error("Collection is no longer in the project.");
        }
        const items = await collection.getItems();
        let written = 0;
        const failures: string[] = [];
        for (const item of items) {
          const content = buildPageContentFromCmsItem({
            item,
            mapping: row.mapping,
          });
          const value = buildCmsFieldValue(config, content, {
            kind: row.mapping.kind,
          });
          try {
            // Sequential on purpose: this writes to the user's live CMS, and a
            // parallel burst across a large collection risks rate limits and
            // makes a partial failure much harder to reason about.
            // oxlint-disable-next-line eslint/no-await-in-loop
            await item.setAttributes({
              fieldData: {
                [row.mapping.outputFieldId]: { type: "string", value },
              },
            });
            written += 1;
          } catch (itemError) {
            failures.push(
              `${content.path} (${value.length} chars): ${errorMessage(itemError)}`
            );
          }
        }
        setStatus(
          [
            `Wrote schema to ${written} of ${items.length} item(s) in ${row.mapping.collectionName}.`,
            ...(failures.length > 0
              ? [
                  "",
                  `Failed (${failures.length}) — first ${Math.min(
                    failures.length,
                    FAILURE_DETAIL_LIMIT
                  )}:`,
                  ...failures.slice(0, FAILURE_DETAIL_LIMIT),
                ]
              : []),
          ].join("\n")
        );
        framer.notify(
          failures.length > 0
            ? `Wrote ${written} item(s), ${failures.length} failed.`
            : `Wrote schema to ${written} item(s).`,
          { variant: failures.length > 0 ? "warning" : "success" }
        );
      } catch (writeError) {
        setError(`Write failed: ${errorMessage(writeError)}`);
      } finally {
        setBusy(null);
      }
    },
    [config]
  );

  const publishSiteGraph = useCallback(async () => {
    setBusy("site");
    setError(null);
    try {
      await framer.setCustomCode({
        html: siteCustomCode,
        location: "headStart",
      });
      setStatus(
        `Site snippet written (${snippetKb} KB, Organization and WebSite only). This replaces the old all-pages snippet. Republish the site for it to go live.`
      );
      framer.notify("Site snippet written to custom code.", {
        variant: "success",
      });
    } catch (publishError) {
      setError(`Couldn't write custom code: ${errorMessage(publishError)}`);
    } finally {
      setBusy(null);
    }
  }, [siteCustomCode, snippetKb]);

  const applyToAllPages = useCallback(async () => {
    setBusy("pages");
    setError(null);
    try {
      const { created, insertUrl } = await ensureStructuredDataFile();
      setHasComponentFile(true);
      // Clean up layers an earlier run left outside every page.
      await removeLooseInstances(insertUrl);
      // Older runs could add a second copy after the code file changed.
      const removedDuplicates = await removeDuplicateInstances(insertUrl);
      const [pageNodes, instances] = await Promise.all([
        framer.getNodesWithType("WebPageNode"),
        findPageInstances(insertUrl),
      ]);
      const nodesById = new Map(pageNodes.map((node) => [node.id, node]));
      let added = 0;
      let updated = 0;
      const failures: string[] = [];
      const doneIds = new Set<string>();
      for (const page of staticPages) {
        const node = nodesById.get(page.nodeId);
        const existing = instances.get(page.nodeId);
        if (!node) {
          failures.push(`${page.path}: page is gone, scan again`);
          continue;
        }
        if (
          existing &&
          pageSchemaStatus(existing.controls.json, page.json) === "done"
        ) {
          // Done already, but an older run may have left extra copies.
          // oxlint-disable-next-line eslint/no-await-in-loop
          await tidyPage(existing, insertUrl, page.json, page.nodeId);
          doneIds.add(page.nodeId);
          continue;
        }
        try {
          // One page at a time on purpose: this edits the user's canvas, and
          // a partial failure is much easier to read in order.
          // oxlint-disable-next-line eslint/no-await-in-loop
          const result = await applyToPage({
            existing,
            insertUrl,
            json: page.json,
            page: node,
          });
          if (result === "added") {
            added += 1;
          } else {
            updated += 1;
          }
          doneIds.add(page.nodeId);
        } catch (pageError) {
          failures.push(`${page.path}: ${errorMessage(pageError)}`);
        }
      }
      setStaticPages((current) =>
        current.map((page) =>
          doneIds.has(page.nodeId) ? { ...page, status: "done" } : page
        )
      );
      setStatus(
        [
          created ? `Added the ${STRUCTURED_DATA_FILE_NAME} code file.` : "",
          removedDuplicates > 0
            ? `Removed ${removedDuplicates} duplicate layer(s).`
            : "",
          `Added to ${added} page(s). Updated ${updated} page(s). ${
            doneIds.size - added - updated
          } page(s) were already done.`,
          ...(failures.length > 0
            ? [
                `Failed (${failures.length}) - first ${Math.min(
                  failures.length,
                  FAILURE_DETAIL_LIMIT
                )}:`,
                ...failures.slice(0, FAILURE_DETAIL_LIMIT),
              ]
            : []),
          "Publish the site for it to go live.",
        ]
          .filter(Boolean)
          .join("\n")
      );
      framer.notify(
        failures.length > 0
          ? `Structured data: ${failures.length} page(s) failed.`
          : "Structured data is on every static page.",
        { variant: failures.length > 0 ? "warning" : "success" }
      );
    } catch (applyError) {
      setError(`Couldn't apply to pages: ${errorMessage(applyError)}`);
    } finally {
      setBusy(null);
    }
  }, [staticPages]);

  const openPage = useCallback(async (nodeId: string) => {
    try {
      await framer.navigateTo(nodeId);
    } catch (navigateError) {
      setError(`Couldn't open the page: ${errorMessage(navigateError)}`);
    }
  }, []);

  const totalIssues = useMemo(
    () =>
      staticPages.reduce((sum, page) => sum + page.issues.length, 0) +
      cmsPreview.reduce((sum, item) => sum + item.issues.length, 0),
    [staticPages, cmsPreview]
  );

  return (
    <section className="panel">
      <div className="panel-topline">
        <div>
          <div className="panel-label">Structured data</div>
          <div className="panel-muted">
            Gives every page its own JSON-LD. Static pages get a hidden
            StructuredData component that Framer renders into the page HTML. The
            site snippet holds the organization. CMS collections use one
            template snippet each.
          </div>
        </div>
      </div>

      <div className="schema__actions">
        <button
          className="btn btn--primary"
          disabled={scanning}
          onClick={() => void scan()}
          type="button"
        >
          {scanning ? "Scanning…" : "Scan project"}
        </button>
        <button
          className="btn btn--ghost"
          onClick={() => setShowCmsWrite((current) => !current)}
          type="button"
        >
          {showCmsWrite ? "Hide CMS write" : "Advanced: CMS write"}
        </button>
      </div>

      {status ? (
        <pre className="schema__status schema__status--log">{status}</pre>
      ) : null}
      {error ? (
        <div className="schema__status schema__status--error">{error}</div>
      ) : null}
      {totalIssues > 0 ? (
        <div className="schema__status schema__status--error">
          {totalIssues} validation issue(s) below — fix before publishing.
        </div>
      ) : null}

      {staticPages.length > 0 ? (
        <div className="schema__section">
          <div className="schema__section-head">
            <span>Pages</span>
            <span className="panel-muted">
              {statusCounts.done} done · {statusCounts.missing} missing ·{" "}
              {statusCounts.outdated} out of date
            </span>
          </div>
          <div className="panel-muted">
            Apply puts a hidden StructuredData component on each page and fills
            in that page’s JSON-LD. Run it again after content changes; it
            updates the same component and never adds a second one.
            {hasComponentFile === false
              ? ` The first run also adds the ${STRUCTURED_DATA_FILE_NAME} code file.`
              : ""}
          </div>
          <div className="schema__actions">
            <button
              className="btn btn--primary"
              disabled={
                !canApplyToPages ||
                busy === "pages" ||
                statusCounts.done === staticPages.length
              }
              onClick={() => void applyToAllPages()}
              type="button"
            >
              {busy === "pages"
                ? "Applying…"
                : `Apply to all pages (${
                    staticPages.length - statusCounts.done
                  })`}
            </button>
          </div>
          {canApplyToPages ? null : (
            <div className="panel-muted">
              You don’t have permission to add code files or edit pages in this
              project.
            </div>
          )}
          {staticPages.map((page) => (
            <div className="schema__row" key={page.path}>
              <div className="schema__row-head">
                <span>
                  {page.path} · {classifyPath(page.path)}
                </span>
                <span
                  className={`schema__page-status schema__page-status--${page.status}`}
                >
                  {PAGE_STATUS_LABELS[page.status]}
                </span>
              </div>
              <div className="schema__actions">
                <button
                  className="btn btn--ghost btn--small"
                  onClick={() => void openPage(page.nodeId)}
                  type="button"
                >
                  Open page
                </button>
              </div>
              {page.issues.map((issue) => (
                <div
                  className="schema__issue"
                  key={`${page.path}-${issue.message}`}
                >
                  {issue.severity === "error" ? "Error" : "Warning"}:{" "}
                  {issue.message}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}

      <details className="schema__section">
        <summary>Company details</summary>
        <div className="check-grid">
          <label>
            <span>Canonical origin</span>
            <input
              className="form-control"
              onChange={(event) => updateConfig({ origin: event.target.value })}
              placeholder={DEFAULT_SCHEMA_CONFIG.origin}
              type="text"
              value={config.origin}
            />
          </label>
          <label>
            <span>Organization name</span>
            <input
              className="form-control"
              onChange={(event) =>
                updateConfig({ organizationName: event.target.value })
              }
              type="text"
              value={config.organizationName}
            />
          </label>
          <label>
            <span>Description</span>
            <textarea
              className="form-control"
              onChange={(event) =>
                updateConfig({ description: event.target.value })
              }
              rows={3}
              value={config.description}
            />
          </label>
          <label>
            <span>Logo URL</span>
            <input
              className="form-control"
              onChange={(event) =>
                updateConfig({ logoUrl: event.target.value })
              }
              type="text"
              value={config.logoUrl ?? ""}
            />
          </label>
          <label>
            <span>Profile URLs (sameAs, one per line)</span>
            <textarea
              className="form-control"
              onChange={(event) =>
                updateConfig({
                  sameAs: event.target.value
                    .split("\n")
                    .map((line) => line.trim())
                    .filter(Boolean),
                })
              }
              rows={3}
              value={(config.sameAs ?? []).join("\n")}
            />
          </label>
        </div>
      </details>

      <div className="schema__section">
        <div className="schema__section-head">
          <span>Site snippet</span>
          <span className="panel-muted">
            Organization + WebSite · {snippetKb} KB
          </span>
        </div>
        <div className="panel-muted">
          Goes on every page, so it holds only the organization and the website.
          Let the plugin write it, or paste it into Site Settings → Custom Code
          (head). Writing it replaces the old snippet that held every page’s
          data.
        </div>
        <div className="schema__actions">
          <button
            className="btn btn--primary"
            disabled={!canSetCustomCode || busy === "site"}
            onClick={() => void publishSiteGraph()}
            type="button"
          >
            {busy === "site" ? "Writing…" : "Write site snippet"}
          </button>
          <button
            className="btn btn--ghost"
            onClick={() => void copy("site", siteCustomCode)}
            type="button"
          >
            {copied === "site" ? "Copied" : "Copy"}
          </button>
        </div>
        {canSetCustomCode ? null : (
          <div className="panel-muted">
            You don’t have permission to set custom code in this project — copy
            it and paste it into Site Settings instead.
          </div>
        )}
        <pre className="schema__code">{siteCustomCode}</pre>
      </div>

      {collections.map((row) => {
        const readiness = checkMappingReadiness(row.mapping);
        // Only offer fields whose stored type matches what we write, so the
        // dropdown can't produce a mapping the CMS will reject.
        const textFields = fieldsOfType(row.fields, TEXT_FIELD_TYPES);
        // A field we read from must never appear as a write target.
        const readRoleIds = new Set(
          [
            row.mapping.titleFieldId,
            row.mapping.descriptionFieldId,
            row.mapping.bodyFieldId,
            row.mapping.datePublishedFieldId,
            row.mapping.imageFieldId,
          ].filter(Boolean)
        );
        const outputFields = fieldsOfType(
          row.fields,
          OUTPUT_FIELD_TYPES
        ).filter((field) => !readRoleIds.has(field.id));
        // Framer substitutes by field NAME, so resolve ids back to names.
        const nameOf = (fieldId: string): string | undefined =>
          row.fields.find((field) => field.id === fieldId)?.name;
        const templateSnippet = row.mapping.pathPrefix
          ? buildCmsTemplateSnippet(config, {
              fieldNames: {
                datePublished: nameOf(row.mapping.datePublishedFieldId),
                description: nameOf(row.mapping.descriptionFieldId),
                image: nameOf(row.mapping.imageFieldId),
                slug: row.mapping.slugFieldName || "Slug",
                title: nameOf(row.mapping.titleFieldId),
              },
              kind: row.mapping.kind,
              pathPrefix: row.mapping.pathPrefix,
            })
          : "";
        const bodyFields = fieldsOfType(row.fields, BODY_FIELD_TYPES);
        const imageFields = fieldsOfType(row.fields, IMAGE_FIELD_TYPES);
        const dateFields = fieldsOfType(row.fields, DATE_FIELD_TYPES);
        return (
          <div className="schema__section" key={row.mapping.collectionId}>
            <div className="schema__section-head">
              <span>{row.mapping.collectionName}</span>
              <span className="panel-muted">{row.itemCount} item(s)</span>
            </div>
            <div className="panel-muted">
              Fields:{" "}
              {row.fields.length === 0
                ? "none found"
                : row.fields
                    .map((field) => `${field.name} (${field.type})`)
                    .join(", ")}
            </div>
            <div className="check-grid">
              <label>
                <span>Published path prefix</span>
                <input
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      pathPrefix: event.target.value,
                    })
                  }
                  placeholder="/case-studies"
                  type="text"
                  value={row.mapping.pathPrefix}
                />
              </label>
              <label>
                <span>Schema type</span>
                <select
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      kind: event.target
                        .value as CollectionSchemaMapping["kind"],
                    })
                  }
                  value={row.mapping.kind}
                >
                  <option value="caseStudy">Case study (Article)</option>
                  <option value="blogPost">Blog post (BlogPosting)</option>
                  <option value="guide">Guide (TechArticle)</option>
                  <option value="service">Service</option>
                  <option value="generic">Plain page (WebPage)</option>
                </select>
              </label>
              <label>
                <span>Title field</span>
                <select
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      titleFieldId: event.target.value,
                    })
                  }
                  value={row.mapping.titleFieldId}
                >
                  <option value="">— none —</option>
                  {textFields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.name} ({field.type})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Description field</span>
                <select
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      descriptionFieldId: event.target.value,
                    })
                  }
                  value={row.mapping.descriptionFieldId}
                >
                  <option value="">— none —</option>
                  {textFields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.name} ({field.type})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Image field</span>
                <select
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      imageFieldId: event.target.value,
                    })
                  }
                  value={row.mapping.imageFieldId}
                >
                  <option value="">— none —</option>
                  {imageFields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.name} ({field.type})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Body field</span>
                <select
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      bodyFieldId: event.target.value,
                    })
                  }
                  value={row.mapping.bodyFieldId}
                >
                  <option value="">— none —</option>
                  {bodyFields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.name} ({field.type})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Date field</span>
                <select
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      datePublishedFieldId: event.target.value,
                    })
                  }
                  value={row.mapping.datePublishedFieldId}
                >
                  <option value="">— none —</option>
                  {dateFields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.name} ({field.type})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Write schema into (plain text field)</span>
                <select
                  className="form-control"
                  onChange={(event) =>
                    updateMapping(row.mapping.collectionId, {
                      outputFieldId: event.target.value,
                    })
                  }
                  value={row.mapping.outputFieldId}
                >
                  <option value="">— none —</option>
                  {outputFields.map((field) => (
                    <option key={field.id} value={field.id}>
                      {field.name} ({field.type})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {readiness.conflicts.length > 0 ? (
              <div className="schema__status schema__status--error">
                The schema output field is also this collection’s{" "}
                {readiness.conflicts.join(" and ")} field. Writing would
                overwrite that content — pick a dedicated plain text field
                before running this.
              </div>
            ) : null}
            {outputFields.length === 0 ? (
              <div className="panel-muted">
                This collection has no plain text field, so there is nowhere to
                write the schema. Add one in the CMS (name it “Schema JSON”) and
                scan again.
              </div>
            ) : null}
            {readiness.ready ? null : (
              <div className="panel-muted">
                Still need: {readiness.missing.join(", ")}.
              </div>
            )}
            <label>
              <span>Slug field name (as Framer shows it)</span>
              <input
                className="form-control"
                onChange={(event) =>
                  updateMapping(row.mapping.collectionId, {
                    slugFieldName: event.target.value,
                  })
                }
                placeholder="Slug"
                type="text"
                value={row.mapping.slugFieldName ?? ""}
              />
            </label>
            <div className="panel-muted">
              CMS pages cannot use the component: the plugin API cannot bind a
              component’s control to a CMS field. So paste this once into the
              collection’s <strong>page template</strong> → Page Settings →
              Custom Code, end of <code>&lt;head&gt;</code> (not the index
              page). Framer fills in each {"{{Field}}"} per item, so every item
              page has only its own JSON-LD in the static HTML. One paste per
              collection, then it stays current on its own. Skip it if the
              template already has its own JSON-LD.
            </div>
            <div className="schema__actions">
              <button
                className="btn btn--primary"
                disabled={!templateSnippet}
                onClick={() =>
                  void copy(`tpl-${row.mapping.collectionId}`, templateSnippet)
                }
                type="button"
              >
                {copied === `tpl-${row.mapping.collectionId}`
                  ? "Copied"
                  : "Copy template snippet"}
              </button>
              <button
                className="btn btn--ghost"
                disabled={busy === row.mapping.collectionId}
                onClick={() => void previewCollection(row)}
                type="button"
              >
                Preview with real data
              </button>
            </div>
            {templateSnippet ? (
              <pre className="schema__code">{templateSnippet}</pre>
            ) : (
              <div className="panel-muted">
                Set the published path prefix above to generate the snippet.
              </div>
            )}
            {showCmsWrite ? (
              <div className="schema__optional">
                <div className="panel-muted">
                  Optional: also store each item’s JSON in a CMS field, so the
                  collection template can render it into the head statically.
                  Only crawlers that skip JavaScript benefit. This writes to the
                  CMS — it needs a dedicated plain text field that holds nothing
                  else.
                </div>
                <button
                  className="btn"
                  disabled={
                    !(canUpdateItems && readiness.ready) ||
                    busy === row.mapping.collectionId
                  }
                  onClick={() => void writeCollection(row)}
                  type="button"
                >
                  {busy === row.mapping.collectionId
                    ? "Writing…"
                    : `Write to CMS field (${row.itemCount} item(s))`}
                </button>
              </div>
            ) : null}
          </div>
        );
      })}

      {cmsPreview.length > 0 ? (
        <div className="schema__section">
          <div className="schema__section-head">
            <span>Preview</span>
          </div>
          {cmsPreview.map((item) => (
            <div className="schema__row" key={item.itemId}>
              <div className="schema__row-head">
                <span>{item.path}</span>
                <button
                  className="btn btn--ghost btn--small"
                  onClick={() => void copy(item.itemId, item.value)}
                  type="button"
                >
                  {copied === item.itemId ? "Copied" : "Copy"}
                </button>
              </div>
              {item.issues.map((issue) => (
                <div
                  className="schema__issue"
                  key={`${item.itemId}-${issue.message}`}
                >
                  {issue.severity === "error" ? "Error" : "Warning"}:{" "}
                  {issue.message}
                </div>
              ))}
              <pre className="schema__code">{item.value}</pre>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
};
