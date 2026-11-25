import assert from "node:assert/strict";
import { test } from "node:test";

import { build } from "esbuild";

const importBundle = async (options) => {
  const result = await build({
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    ...options,
  });
  const source = result.outputFiles[0].text;
  return import(
    `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
  );
};

const lib = importBundle({
  entryPoints: ["src/lib/structured-data-component.ts"],
});

/**
 * Compiles the generated code file with a stub "framer" module, bundled with
 * React and its server renderer so the result needs no module resolution.
 */
const rendererPromise = (async () => {
  const { STRUCTURED_DATA_SOURCE } = await lib;
  const virtual = {
    name: "virtual-modules",
    setup(builder) {
      builder.onResolve(
        { filter: /^(?:framer|structured-data)$/u },
        (args) => ({
          namespace: "virtual",
          path: args.path,
        })
      );
      builder.onLoad({ filter: /.*/u, namespace: "virtual" }, (args) =>
        args.path === "framer"
          ? {
              contents:
                "export const ControlType = { String: 'string' };\nexport const addPropertyControls = () => undefined;",
              loader: "js",
            }
          : {
              contents: STRUCTURED_DATA_SOURCE,
              loader: "tsx",
              resolveDir: process.cwd(),
            }
      );
    },
  };
  const bundle = await importBundle({
    define: { "process.env.NODE_ENV": '"production"' },
    jsx: "automatic",
    plugins: [virtual],
    stdin: {
      contents: [
        'import { createElement } from "react";',
        'import { renderToStaticMarkup } from "react-dom/server.browser";',
        'import StructuredData from "structured-data";',
        "export const render = (props) => renderToStaticMarkup(createElement(StructuredData, props));",
      ].join("\n"),
      loader: "js",
      resolveDir: process.cwd(),
    },
  });
  return bundle.render;
})();

const renderComponent = async (props) => (await rendererPromise)(props);

const GRAPH = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@id": "https://rolemodelsoftware.com/services#webpage",
      "@type": "CollectionPage",
      name: "Services </script><script>alert(1)</script>",
      url: "https://rolemodelsoftware.com/services",
    },
  ],
};

test("component renders one ld+json script with the page's graph", async () => {
  const html = await renderComponent({ json: JSON.stringify(GRAPH) });

  const match = html.match(
    /^<script type="application\/ld\+json">(?<json>.*)<\/script>$/u
  );
  assert.ok(match, html);
  assert.deepEqual(JSON.parse(match.groups.json), GRAPH);
});

test("component escapes < so JSON cannot close the script tag", async () => {
  const html = await renderComponent({ json: JSON.stringify(GRAPH) });

  assert.equal(html.match(/<\/script>/gu).length, 1);
  assert.match(html, /\\u003c\/script>/u);
});

test("component renders nothing for empty or invalid json", async () => {
  assert.equal(await renderComponent({}), "");
  assert.equal(await renderComponent({ json: "" }), "");
  assert.equal(await renderComponent({ json: "{not json" }), "");
});

test("generated file starts with the header and has no visible markup", async () => {
  const { STRUCTURED_DATA_HEADER, STRUCTURED_DATA_SOURCE } = await lib;

  assert.ok(STRUCTURED_DATA_SOURCE.startsWith(STRUCTURED_DATA_HEADER));
  assert.ok(!STRUCTURED_DATA_SOURCE.includes("<div"));
  assert.match(STRUCTURED_DATA_SOURCE, /ControlType\.String/u);
});

test("status: missing, done, out of date", async () => {
  const { pageSchemaStatus } = await lib;
  const next = JSON.stringify(GRAPH);

  assert.equal(pageSchemaStatus(undefined, next), "missing");
  assert.equal(pageSchemaStatus(null, next), "missing");
  assert.equal(pageSchemaStatus(next, next), "done");
  assert.equal(pageSchemaStatus(JSON.stringify(GRAPH, null, 2), next), "done");
  assert.equal(
    pageSchemaStatus(JSON.stringify({ ...GRAPH, extra: 1 }), next),
    "outdated"
  );
  assert.equal(pageSchemaStatus("", next), "outdated");
});

test("buildPageJson is compact and round-trips", async () => {
  const { buildPageJson } = await lib;
  const json = buildPageJson(GRAPH);

  assert.ok(!json.includes("\n"));
  assert.deepEqual(JSON.parse(json), GRAPH);
});

test("finds our instances by component name or insert url", async () => {
  const { isStructuredDataInstance } = await lib;
  const url = "https://framer.com/m/StructuredData-abc.js";

  assert.ok(
    isStructuredDataInstance(
      { componentName: "StructuredData", insertURL: null },
      null
    )
  );
  assert.ok(
    isStructuredDataInstance({ componentName: null, insertURL: url }, url)
  );
  assert.ok(
    !isStructuredDataInstance(
      { componentName: "BlogPostMeta", insertURL: "other" },
      url
    )
  );
  assert.ok(
    !isStructuredDataInstance({ componentName: null, insertURL: null }, null)
  );
});

test("still finds an instance after the code file gets a new version", async () => {
  const { isStructuredDataInstance, withoutModuleVersion } = await lib;
  const before = "https://framer.com/m/StructuredData-CcHb.js@7SLlLjAwt";
  const after = "https://framer.com/m/StructuredData-CcHb.js@Zq81Kd02";

  assert.equal(
    withoutModuleVersion(before),
    "https://framer.com/m/StructuredData-CcHb.js"
  );
  assert.ok(
    isStructuredDataInstance({ componentName: null, insertURL: before }, after)
  );
  assert.ok(
    isStructuredDataInstance(
      {
        componentName: null,
        insertURL: null,
        name: "Structured Data (Preflight)",
      },
      after
    )
  );
  assert.ok(
    !isStructuredDataInstance(
      { componentName: null, insertURL: "https://framer.com/m/Other.js@1" },
      after
    )
  );
});

test("keeps one instance per page and lists the rest", async () => {
  const { findDuplicateInstanceIds } = await lib;

  assert.deepEqual(
    findDuplicateInstanceIds([
      { id: "a", pageId: "services" },
      { id: "b", pageId: "home" },
      { id: "c", pageId: "services" },
      { id: "d", pageId: null },
      { id: "e", pageId: "services" },
    ]),
    ["c", "e"]
  );
  assert.deepEqual(findDuplicateInstanceIds([]), []);
});

const codeFile = (content) => ({
  content,
  name: "StructuredData.tsx",
  path: "StructuredData.tsx",
});

test("only updates a code file the plugin generated", async () => {
  const {
    STRUCTURED_DATA_HEADER,
    STRUCTURED_DATA_SOURCE,
    isStructuredDataFile,
    shouldUpdateFile,
  } = await lib;

  assert.ok(isStructuredDataFile(codeFile("")));
  assert.ok(
    isStructuredDataFile({
      content: "",
      name: "x",
      path: "src/StructuredData.tsx",
    })
  );
  assert.ok(
    !isStructuredDataFile({ content: "", name: "Other.tsx", path: "Other.tsx" })
  );
  assert.equal(shouldUpdateFile(codeFile(STRUCTURED_DATA_SOURCE)), false);
  assert.equal(
    shouldUpdateFile(codeFile(`${STRUCTURED_DATA_HEADER}\nold`)),
    true
  );
  assert.equal(shouldUpdateFile(codeFile("// hand written")), false);
});

test("new instances are pinned, tiny, locked and visible", async () => {
  const { STRUCTURED_DATA_INSTANCE_ATTRIBUTES } = await lib;

  assert.equal(STRUCTURED_DATA_INSTANCE_ATTRIBUTES.position, "absolute");
  assert.equal(STRUCTURED_DATA_INSTANCE_ATTRIBUTES.width, "1px");
  assert.equal(STRUCTURED_DATA_INSTANCE_ATTRIBUTES.height, "1px");
  assert.equal(STRUCTURED_DATA_INSTANCE_ATTRIBUTES.locked, true);
  assert.equal("visible" in STRUCTURED_DATA_INSTANCE_ATTRIBUTES, false);
});

test("counts statuses", async () => {
  const { countStatuses } = await lib;

  assert.deepEqual(countStatuses(["done", "missing", "done", "outdated"]), {
    done: 2,
    missing: 1,
    outdated: 1,
  });
});

test("page status comes from the layers in the page frame", async () => {
  const { pageLayerStatus } = await lib;
  const json = '{"@context":"https://schema.org"}';

  assert.equal(pageLayerStatus([], json), "missing");
  assert.equal(pageLayerStatus([json], json), "done");
  assert.equal(pageLayerStatus(['{"a":1}'], json), "outdated");
  // Extra copies need Apply, even when one of them is right.
  assert.equal(pageLayerStatus([json, json, json], json), "outdated");
});
