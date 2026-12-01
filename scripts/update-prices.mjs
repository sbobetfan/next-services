// update-prices.mjs — hourly pipeline that fetches current fuel prices from
// the Fuel Finder API, filters to stations we have mapped, and writes
// ../data/fuel-prices.json for the iOS app to consume.
//
// Run manually: npm run update-prices
// Run via CI: triggered hourly by .github/workflows/update-fuel-prices.yml

import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE_URL = 'https://www.fuel-finder.service.gov.uk';
const MAPPING_FILE = './station-mapping.json';
const OUTPUT_FILE = '../data/fuel-prices.json';
const CLIENT_ID = process.env.FUEL_FINDER_CLIENT_ID;
const CLIENT_SECRET = process.env.FUEL_FINDER_CLIENT_SECRET;

if (!CLIENT_ID || !CLIENT_SECRET) {
    console.error('❌ Missing credentials in .env');
    process.exit(1);
}

const MAX_ATTEMPTS = 4;
const REQUEST_TIMEOUT_MS = 60_000;
const RETRY_BASE_MS = 2_000;

// fetch() hides the real reason for a network failure in err.cause (which can
// be nested, or an AggregateError when several addresses were tried).
function describeError(err) {
    const parts = [];
    for (let e = err; e; e = e.cause) {
        const text = e.message || e.name || String(e);
        parts.push(e.code && !text.includes(e.code) ? `${text} [${e.code}]` : text);
        for (const inner of e.errors ?? []) {
            parts.push(inner.message || String(inner));
        }
    }
    return parts.join(' ← ');
}

// Fetches a URL and reads its body, retrying network errors, timeouts, 429s
// and 5xxs with increasing delays. Other statuses go straight to the caller.
async function fetchWithRetry(url, options) {
    for (let attempt = 1; ; attempt++) {
        let reason;
        try {
            const response = await fetch(url, {
                ...options,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            // Read the body here so a connection dropped mid-body is retried too.
            const body = await response.text();
            const retryable = response.status === 429 || response.status >= 500;
            if (!retryable || attempt === MAX_ATTEMPTS) {
                return { response, body };
            }
            reason = `HTTP ${response.status}`;
        } catch (err) {
            if (attempt === MAX_ATTEMPTS) throw err;
            reason = describeError(err);
        }

        const delay = RETRY_BASE_MS * 2 ** (attempt - 1);
        console.log(`\n   ⚠️ Attempt ${attempt} of ${MAX_ATTEMPTS} failed: ${reason}. Retrying in ${delay / 1000}s...`);
        await new Promise(r => setTimeout(r, delay));
    }
}

async function getAccessToken() {
    console.log('🔑 Requesting access token...');

    const { response, body } = await fetchWithRetry(`${BASE_URL}/api/v1/oauth/generate_access_token`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'next-services-pipeline/1.0 (github-actions)',
        },
        body: JSON.stringify({
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET,
        }),
    });

    if (!response.ok) {
        const headers = Object.fromEntries(response.headers.entries());
        console.error('Response headers:', JSON.stringify(headers, null, 2));
        console.error('Response body:', body);
        throw new Error(`Token request failed: ${response.status} ${response.statusText}`);
    }

    const data = JSON.parse(body);
    if (!data.success || !data.data?.access_token) {
        throw new Error(`Token response malformed: ${JSON.stringify(data)}`);
    }

    console.log(`   ✓ Token acquired`);
    return data.data.access_token;
}

async function fetchBatch(token, path, batchNumber) {
    const url = `${BASE_URL}${path}?batch-number=${batchNumber}`;
    const { response, body } = await fetchWithRetry(url, {
        headers: { 'Authorization': `Bearer ${token}` },
    });

    if (!response.ok) {
        // 404 = past the last batch, a clean end
        if (response.status === 404) {
            return { done: true, status: 404 };
        }
        // Any other error has either outlasted the retries or isn't retryable.
        // Throw so main() can abort without wiping the JSON.
        throw new Error(`Batch ${batchNumber} failed with HTTP ${response.status}`);
    }

    const data = JSON.parse(body);

    if (data && data.success === false) {
        return { done: true };
    }

    // The API has returned three different shapes over time:
    //   - an array directly
    //   - { data: [...] } wrapper
    //   - an object with numeric string keys ({ "0": {...}, "1": {...} })
    let forecourts;
    if (Array.isArray(data)) {
        forecourts = data;
    } else if (Array.isArray(data?.data)) {
        forecourts = data.data;
    } else if (data && typeof data === 'object') {
        forecourts = Object.values(data);
    }
    if (!Array.isArray(forecourts) || forecourts.length === 0) {
        return { done: true };
    }

    return { done: false, forecourts };
}

async function loadMapping() {
    const mapping = JSON.parse(await fs.readFile(MAPPING_FILE, 'utf-8'));
    const wantedNodeIds = new Set();

    for (const [, entry] of Object.entries(mapping.stations)) {
        for (const fc of entry.fuel_finder) {
            wantedNodeIds.add(fc.node_id);
        }
    }

    return { mapping, wantedNodeIds };
}

async function main() {
    const startTime = Date.now();

    console.log('📂 Loading station mapping...');
    const { mapping, wantedNodeIds } = await loadMapping();
    const stationCount = Object.keys(mapping.stations).length;
    console.log(`   ${wantedNodeIds.size} forecourts to track across ${stationCount} stations`);

    const token = await getAccessToken();

    console.log('📦 Fetching price batches...');
    const priceRecords = new Map();  // node_id → fuel_prices array
    let batchNumber = 1;

    while (true) {
        process.stdout.write(`   Batch ${batchNumber}... `);

        let result;
        try {
            result = await fetchBatch(token, '/api/v1/pfs/fuel-prices', batchNumber);
        } catch (err) {
            console.log('failed');
            throw err;
        }

        if (result.done) {
            console.log(result.status ? `end (HTTP ${result.status})` : 'end');
            break;
        }

        let matchesInBatch = 0;
        for (const fc of result.forecourts) {
            if (wantedNodeIds.has(fc.node_id)) {
                priceRecords.set(fc.node_id, fc.fuel_prices);
                matchesInBatch++;
            }
        }

        console.log(`${result.forecourts.length} forecourts (${matchesInBatch} matched)`);

        await new Promise(r => setTimeout(r, 500));
        batchNumber++;
    }

    console.log('');
    console.log(`✓ Matched ${priceRecords.size} of ${wantedNodeIds.size} tracked forecourts`);

    // Closure flags live on the station-details endpoint, not fuel-prices.
    console.log('🏪 Fetching station details (closure flags)...');
    const closureMap = new Map();  // node_id → { temporary, permanent }
    let detailsBatch = 1;

    while (true) {
        process.stdout.write(`   Batch ${detailsBatch}... `);

        let result;
        try {
            result = await fetchBatch(token, '/api/v1/pfs', detailsBatch);
        } catch (err) {
            console.log('failed');
            throw err;
        }

        if (result.done) {
            console.log(result.status ? `end (HTTP ${result.status})` : 'end');
            break;
        }

        let flagged = 0;
        for (const fc of result.forecourts) {
            if (wantedNodeIds.has(fc.node_id)) {
                closureMap.set(fc.node_id, {
                    temporary: fc.temporary_closure === true,
                    permanent: fc.permanent_closure === true,
                });
                if (fc.temporary_closure || fc.permanent_closure) flagged++;
            }
        }

        console.log(`${result.forecourts.length} forecourts (${flagged} closures flagged)`);

        await new Promise(r => setTimeout(r, 500));
        detailsBatch++;
    }

    console.log('📝 Building output...');

    const outputStations = {};
    let stationsWithData = 0;

    for (const [stationId, entry] of Object.entries(mapping.stations)) {
        const forecourts = [];

        for (const fc of entry.fuel_finder) {
            const prices = priceRecords.get(fc.node_id);
            if (!prices || prices.length === 0) continue;

            const closure = closureMap.get(fc.node_id);
            if (closure?.permanent) {
                // Permanently closed — its prices are stale by definition.
                console.warn(`   ⚠️ ${stationId}: forecourt is permanently closed — skipping. Consider removing it from station-mapping.json.`);
                continue;
            }

            const priceMap = {};
            let mostRecentUpdate = null;

            for (const p of prices) {
                priceMap[p.fuel_type] = p.price;
                const updatedAt = new Date(p.price_last_updated);
                if (!mostRecentUpdate || updatedAt > mostRecentUpdate) {
                    mostRecentUpdate = updatedAt;
                }
            }

            const forecourtOut = {
                direction: fc.direction,
                brand: fc.brand,
                prices: priceMap,
                last_updated: mostRecentUpdate?.toISOString() || null,
            };
            if (closure?.temporary) {
                forecourtOut.temporarily_closed = true;
            }
            forecourts.push(forecourtOut);
        }

        if (forecourts.length > 0) {
            // Sort forecourts: no-direction first, then alphabetical by direction
            forecourts.sort((a, b) => (a.direction || '').localeCompare(b.direction || ''));
            outputStations[stationId] = { forecourts };
            stationsWithData++;
        }
    }

    if (Object.keys(outputStations).length === 0) {
        throw new Error('Refusing to write empty stations object. The pipeline likely hit a transient API issue.');
    }

    // Reuse the previous timestamp if station data is identical.
    // This means git diff sees no change and skips the commit, keeping
    // the git history clean and avoiding pointless Pages rebuilds.
    let updatedAt = new Date().toISOString();
    try {
        const previous = JSON.parse(await fs.readFile(OUTPUT_FILE, 'utf-8'));
        const sameData = JSON.stringify(previous.stations) === JSON.stringify(outputStations);
        if (sameData && previous.updated_at) {
            updatedAt = previous.updated_at;
            console.log('   (data unchanged — reusing previous timestamp)');
        }
    } catch {
        // No previous file, or unreadable — use fresh timestamp
    }

    const output = {
        updated_at: updatedAt,
        stations: outputStations,
    };

    await fs.mkdir(path.dirname(OUTPUT_FILE), { recursive: true });
    await fs.writeFile(OUTPUT_FILE, JSON.stringify(output, null, 2));

    const stats = await fs.stat(OUTPUT_FILE);
    const sizeKB = (stats.size / 1024).toFixed(1);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    console.log('');
    console.log(`✅ Wrote ${OUTPUT_FILE}`);
    console.log(`   ${stationsWithData} of ${stationCount} stations have fuel data`);
    console.log(`   ${sizeKB} KB • ${elapsed}s total`);
}

main().catch(err => {
    console.error('❌ Error:', describeError(err));
    process.exit(1);
});
