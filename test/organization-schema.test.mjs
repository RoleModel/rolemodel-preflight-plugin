import assert from "node:assert/strict";
import { test } from "node:test";

import { build } from "esbuild";

const loadModule = async (entryPoint) => {
  const result = await build({
    bundle: true,
    entryPoints: [entryPoint],
    format: "esm",
    platform: "node",
    write: false,
  });
  const source = result.outputFiles[0].text;
  return import(
    `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
  );
};

const schema = await loadModule("src/lib/schema.ts");
const { DEFAULT_SCHEMA_CONFIG, mergeSchemaConfig } = await loadModule(
  "src/lib/schema-config.ts"
);

test("default Organization has sameAs profiles and founder Ken Auer", () => {
  const org = schema.buildOrganizationNode(DEFAULT_SCHEMA_CONFIG);
  assert.deepEqual(org.sameAs, [
    "https://www.linkedin.com/company/rolemodel-software",
    "https://clutch.co/profile/rolemodel-software",
    "https://www.youtube.com/channel/UCqIFDQAE8pKIqlVmqDE3FhA",
  ]);
  assert.deepEqual(org.founder, [{ "@type": "Person", name: "Ken Auer" }]);
});

test("a config saved before these fields existed still gets them", () => {
  const {
    founders: _founders,
    sameAs: _sameAs,
    ...older
  } = DEFAULT_SCHEMA_CONFIG;
  const org = schema.buildOrganizationNode(mergeSchemaConfig(older));
  assert.equal(org.sameAs.length, 3);
  assert.equal(org.founder[0].name, "Ken Auer");
});

test("no founders means no founder key", () => {
  const org = schema.buildOrganizationNode({
    ...DEFAULT_SCHEMA_CONFIG,
    founders: [],
  });
  assert.equal(org.founder, undefined);
});
