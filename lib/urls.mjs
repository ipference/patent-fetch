/** Prefix of an ODP website file URL. */
export const WEB_URL_BASE = "https://data.uspto.gov/ui/datasets/products/files/";

/** Prefix of a bare ODP API download URL. */
export const API_URL_BASE = "https://api.uspto.gov/api/v1/datasets/products/files/";

/** Prefix of an ODP website product page. */
export const PRODUCT_URL_BASE = "https://data.uspto.gov/bulkdata/datasets/";

/**
 * @param {string} path `{product}/{year}/{file}`
 * @returns {string}
 */
export const webUrl = (path) => WEB_URL_BASE + path;

/**
 * @param {string} path `{product}/{year}/{file}`
 * @returns {string}
 */
export const apiUrl = (path) => API_URL_BASE + path;

/**
 * @param {string} product ODP product id, such as `PTAPPCLM`
 * @returns {string} the product's page on the ODP website
 */
export const productUrl = (product) => PRODUCT_URL_BASE + product.toLowerCase();

/** The docs section on downloading a capped file by hand and saving it for adoption. */
export const MANUAL_DOWNLOAD_DOCS_URL =
  "https://github.com/ipference/patent-fetch/blob/main/docs/downloads.md#downloading-a-capped-file-by-hand";
