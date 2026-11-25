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
const { DEFAULT_SCHEMA_CONFIG } = await loadModule("src/lib/schema-config.ts");

test("accordion items become plain-text FAQ entries, once each", () => {
  const faqs = schema.faqsFromAccordionItems([
    {
      content: '<p dir="auto">You do. The code is yours &amp; the rules.</p>',
      title: "Who owns it?",
    },
    { content: "<p>Duplicate</p>", title: "Who owns it?" },
    { content: "", title: "Empty answer" },
    { content: "<p>No question</p>" },
  ]);
  assert.deepEqual(faqs, [
    {
      answer: "You do. The code is yours & the rules.",
      question: "Who owns it?",
    },
  ]);
});

test("a page with FAQs gets a FAQPage node", () => {
  const graph = schema.buildPageGraph(DEFAULT_SCHEMA_CONFIG, {
    faqs: [{ answer: "In weeks.", question: "How soon?" }],
    path: "/services",
    source: "canvas",
    title: "Services",
  });
  const faq = graph["@graph"].find((node) => node["@type"] === "FAQPage");
  assert.equal(faq["@id"], "https://rolemodelsoftware.com/services#faq");
  assert.deepEqual(faq.mainEntity, [
    {
      "@type": "Question",
      acceptedAnswer: { "@type": "Answer", text: "In weeks." },
      name: "How soon?",
    },
  ]);
});

test("a page without FAQs has no FAQPage node", () => {
  const graph = schema.buildPageGraph(DEFAULT_SCHEMA_CONFIG, {
    path: "/about",
    source: "canvas",
    title: "About",
  });
  assert.ok(!graph["@graph"].some((node) => node["@type"] === "FAQPage"));
});
