/**
 * Run once in the Apps Script editor to enable direct quotes. Read DOJI's
 * published decoder settings as text, then verify a real quote before saving
 * the decoder key in Script Properties. Log the quote without opening Sheets.
 */
function setupDojiGold() {
  const config = GOLD_UPDATE_CONFIG;
  const bundle = fetchMarketText(config.decoderBundleUrl, { retryDelaysMs: [] });
  const key = readDojiDecoderKey(bundle);
  const quote = fetchDirectDojiQuote(config, key, Date.now() + config.fetchBudgetMs);
  PropertiesService.getScriptProperties().setProperty(config.decoderKeyProperty, key);
  console.log(JSON.stringify(quote));
  return quote;
}

/**
 * Read the decoder key from DOJI's published JavaScript text. The board joins
 * hex fragments (for example, ["aa","bb"] becomes "aabb"). Return the full
 * 64-character hex key, or throw if the bundle no longer matches that format.
 */
function readDojiDecoderKey(bundle) {
  const decoderPattern = /_k=(\[(?:"[\da-fA-F]+",)*"[\da-fA-F]+"\])\.join\(""\);decrypt\(/;
  const match = decoderPattern.exec(bundle);
  if (!match) throw marketDataError('unexpected_doji_decoder');
  const fragments = JSON.parse(match[1]);
  const key = fragments.join('');
  if (!/^[\da-f]{64}$/i.test(key)) throw marketDataError('unexpected_doji_decoder');
  return key;
}

/**
 * Fetch and decrypt DOJI's price table, select the ring, and check freshness.
 * The log fields "via" and "attempts" describe this fetch. For example,
 * "doji" and 1 mean the direct API returned a usable quote on the first call.
 */
function fetchDirectDojiQuote(config, key, deadlineMs) {
  if (!key) throw marketDataError('doji_decoder_not_configured');
  if (!/^[\da-f]{64}$/i.test(key)) throw marketDataError('invalid_doji_decoder_key');
  const options = { ...config.apiRequest, deadlineMs };
  return fetchMarketData(config.apiUrl, options, (body, attempts) => {
    const rows = decodeDojiPriceTable(body, key);
    const quote = parseDojiApiQuote(rows, config);
    const freshQuote = requireFreshGoldQuote(quote, config);
    return { ...freshQuote, via: 'doji', attempts };
  });
}

/**
 * Follow the decoder used by DOJI's public price board. Base64-decoding the
 * response's "data" field yields a 16-byte initialization vector (IV) followed
 * by ciphertext. AES-256-CBC decryption with the board's key removes PKCS#7
 * padding and yields UTF-8 JSON. Parsing that JSON returns the product rows.
 */
function decodeDojiPriceTable(body, keyHex) {
  let envelope;
  try {
    envelope = JSON.parse(body);
  } catch {
    throw marketDataError('unexpected_doji_envelope');
  }
  if (envelope?.status !== true || typeof envelope.data !== 'string') {
    throw marketDataError('unexpected_doji_envelope');
  }
  try {
    const bytes = Uint8Array.from(Utilities.base64Decode(envelope.data));
    const key = Uint8Array.from(keyHex.match(/../g), pair => parseInt(pair, 16));
    const blockSize = 16;
    if (bytes.length < 2 * blockSize || bytes.length % blockSize !== 0) {
      throw marketDataError('invalid_doji_payload');
    }
    const iv = bytes.subarray(0, blockSize);
    const ciphertext = bytes.subarray(blockSize);
    const plaintext = getDojiAes().cbc(key, iv).decrypt(ciphertext);
    // Apps Script Blob accepts signed Java bytes. Preserve all UTF-8 name bytes.
    const signedBytes = new Int8Array(plaintext.buffer, plaintext.byteOffset, plaintext.length);
    const blob = Utilities.newBlob(Array.from(signedBytes));
    const json = blob.getDataAsString('UTF-8');
    return JSON.parse(json);
  } catch {
    throw marketDataError('invalid_doji_payload');
  }
}

/**
 * Find the configured ring among active domestic gold rows (type "G").
 * DOJI lists priceDojiBuyIn in thousands of VND per chi. For example, 13200
 * × 1000 VND × 10 chi per tael gives a buyback price of 132000000 VND per tael.
 * The quote's effectiveAt comes from this ring's own UTC updateDate.
 */
function parseDojiApiQuote(rows, config) {
  if (!Array.isArray(rows)) throw marketDataError('unexpected_gold_table');
  const matches = rows.filter(row => {
    if (row?.type !== 'G' || row.isActive !== true) return false;
    const name = row.name || row.materialName;
    return typeof name === 'string' && name.normalize('NFC').trim() === config.referenceProduct;
  });
  if (!matches.length) throw marketDataError('missing_gold_product');
  if (matches.length > 1) throw marketDataError('duplicate_gold_product');
  const [ring] = matches;
  const price = dojiBuyPricePerTael(ring.priceDojiBuyIn);
  const stamp = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,7})?Z$/.exec(ring.updateDate);
  if (!stamp || !Number.isFinite(parseIsoDate(stamp[1]))) throw marketDataError('invalid_gold_timestamp');
  // DOJI publishes up to seven fractional digits. JavaScript dates use milliseconds.
  const effectiveAt = ring.updateDate.replace(/(\.\d{3})\d+Z$/, '$1Z');
  return buildDojiGoldQuote(config, price, effectiveAt, config.apiUrl);
}
