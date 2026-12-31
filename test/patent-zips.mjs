// Makes small zips of patent documents, for the index tests. Not a test file.

import { posix } from "node:path";

import { parseName } from "../lib/catalog.mjs";
import { zipBytes } from "./zips.mjs";

/**
 * @param {{ root: string, tag: string, number: string }} opts `tag` is the opening root tag's text
 * @returns {string} one document, with only what's needed to read its number
 */
const v4 = ({ root, tag, number }) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${tag}>`,
    "<publication-reference><document-id><country>US</country>",
    `<doc-number>${number}</doc-number><kind>B2</kind><date>20240102</date>`,
    `</document-id></publication-reference>`,
    `</${root}>`,
    "",
  ].join("\n");

/** @param {string} number as an `ipg` file writes it, such as `D1010000` */
export const ipgDoc = (number) => v4({ root: "us-patent-grant", tag: "us-patent-grant", number });

/** @param {string} number 11 digits */
export const ipaDoc = (number) =>
  v4({ root: "us-patent-application", tag: "us-patent-application", number });

/** @param {string} number its patent's */
export const sequenceDoc = (number) =>
  v4({ root: "sequence-cwu", tag: 'sequence-cwu id="SEQLST-0"', number });

/** @param {string} wku 9 characters: the padded number and its check digit */
export const apsDoc = (wku) => `PATN\nWKU  ${wku}\nSRC  5\nISD  19760106\nTTL  A thing\n`;

/**
 * @param {{ file: string, docs: string[] }} opts `file` is the zip's name
 * @returns {Promise<Buffer>} a zip holding `docs` in one member, as a weekly file does
 */
export const patentZip = ({ file, docs }) => {
  if (!parseName(file)) {
    throw new Error(`${file} isn't a weekly file's name`);
  }

  const name = posix.basename(file, ".zip");
  const ext = name.startsWith("pftaps") ? "txt" : "xml";

  return zipBytes({ entries: [{ name: `${name}.${ext}`, data: docs.join(""), method: 8 }] });
};
