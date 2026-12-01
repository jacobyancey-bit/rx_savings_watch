#!/usr/bin/env node
/**
 * Audit and optionally prune mis-matched generic CMS NADAC rows from market_availability.
 *
 * Defaults to --dry-run (read-only audit, no database writes).
 * Pass --apply to delete rejected rows inside a transaction and re-run GenericLaunchDetector.
 * Pass --db=/path/to/copy.db to target a specific database file (recommended for testing on a copy).
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../src/config');
const { matchesNadacIngredientProfile } = require('../src/ingestion/live_feeds');
const { evaluateGenericAvailability, calculateMatchedSavings } = require('../src/detector/rules');

function parseArgs(argv) {
  const apply = argv.includes('--apply');
  const dbArg = argv.find(a => a.startsWith('--db='));
  const dbPath = dbArg ? path.resolve(dbArg.slice('--db='.length)) : config.DB_PATH;
  return { apply, dbPath };
}

function createBackup(dbPath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${dbPath}.bak-${stamp}`;
  fs.copyFileSync(dbPath, backupPath);
  const stat = fs.statSync(backupPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Backup verification failed: ${backupPath} is empty or missing.`);
  }
  for (const suffix of ['-wal', '-shm']) {
    const src = `${dbPath}${suffix}`;
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, `${backupPath}${suffix}`);
    }
  }
  return backupPath;
}

function run({ apply = false, dbPath = config.DB_PATH } = {}) {
  let backupPath = null;
  if (apply) {
    backupPath = createBackup(dbPath);
  }
  const db = new DatabaseSync(dbPath, { readOnly: !apply });
  try {
    const drugs = db.prepare('SELECT * FROM drugs ORDER BY id').all();
    const rejectedRows = [];
    const changedAvailability = [];
    const priceImpact = [];

    for (const drug of drugs) {
      const gs = db.prepare('SELECT * FROM generic_status WHERE drug_id = ?').all(drug.id);
      const ma = db.prepare('SELECT * FROM market_availability WHERE drug_id = ?').all(drug.id);

      const nadacRows = ma.filter(r => r.source === 'cms_nadac');
      const genericNadacRows = nadacRows.filter(r =>
        r.marketing_category !== 'NDA' &&
        !/\(Brand\)\s*$/i.test(r.package_description || '')
      );

      const rejectedIds = new Set();
      for (const row of nadacRows) {
        const isBrandRow =
          row.marketing_category === 'NDA' ||
          /\(Brand\)\s*$/i.test(row.package_description || '');
        const ok = matchesNadacIngredientProfile(
          row.package_description,
          drug.generic_name,
          isBrandRow,
          { drug, brandName: drug.brand_name }
        );
        if (!ok) {
          rejectedIds.add(row.id);
          rejectedRows.push({
            id: row.id,
            drug: drug.brand_name || drug.generic_name,
            rxcui: drug.rxcui,
            ndc: row.ndc,
            marketing_category: row.marketing_category,
            description: row.package_description,
            date: row.nadac_effective_date,
          });
        }
      }

      if (rejectedIds.size === 0) continue;

      const maAfter = ma.filter(r => !rejectedIds.has(r.id));
      const remainingGenericNadac = genericNadacRows.filter(r => !rejectedIds.has(r.id));

      const availBefore = evaluateGenericAvailability(drug, gs, ma);
      const availAfter = evaluateGenericAvailability(drug, gs, maAfter);
      if (availBefore.available !== availAfter.available) {
        changedAvailability.push({
          drug: drug.brand_name || drug.generic_name,
          rxcui: drug.rxcui,
          before: availBefore.available,
          after: availAfter.available,
        });
      }

      const savBefore = calculateMatchedSavings(ma, drug.brand_name);
      const savAfter = calculateMatchedSavings(maAfter, drug.brand_name);
      const lostAllGenericNadac = remainingGenericNadac.length === 0;
      const matchedChanged =
        savBefore.genericPrice !== savAfter.genericPrice ||
        savBefore.brandPrice !== savAfter.brandPrice ||
        savBefore.savingsPct !== savAfter.savingsPct;

      if (lostAllGenericNadac || matchedChanged) {
        priceImpact.push({
          drug: drug.brand_name || drug.generic_name,
          rxcui: drug.rxcui,
          lostAllGenericNadac,
          remainingGenericNadac: remainingGenericNadac.length,
          before: { brand: savBefore.brandPrice, generic: savBefore.genericPrice, savingsPct: savBefore.savingsPct },
          after: { brand: savAfter.brandPrice, generic: savAfter.genericPrice, savingsPct: savAfter.savingsPct },
        });
      }
    }

    let deletedCount = 0;
    if (apply && rejectedRows.length > 0) {
      const delStmt = db.prepare('DELETE FROM market_availability WHERE id = ?');
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of rejectedRows) {
          const info = delStmt.run(r.id);
          deletedCount += Number(info.changes || 0);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }

    return {
      mode: apply ? 'apply' : 'dry-run',
      dbPath,
      backupPath,
      drugsChecked: drugs.length,
      rejectedRowsCount: rejectedRows.length,
      rejectedDrugsCount: new Set(rejectedRows.map(r => r.rxcui)).size,
      deletedCount,
      changedAvailability,
      priceImpact,
      rejectedRows,
    };
  } finally {
    db.close();
  }
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const result = run(opts);
  console.log(`[prune-bad-nadac] mode=${result.mode} db=${result.dbPath}`);
  if (result.backupPath) {
    console.log(`  backup=${result.backupPath}`);
  }
  console.log(`  drugsChecked=${result.drugsChecked} rejectedRows=${result.rejectedRowsCount} rejectedDrugs=${result.rejectedDrugsCount} deleted=${result.deletedCount}`);
  console.log(`  changedAvailability=${result.changedAvailability.length} priceImpact=${result.priceImpact.length}`);
  if (result.changedAvailability.length > 0) {
    console.log('  Availability changes:', JSON.stringify(result.changedAvailability));
  }
  if (result.priceImpact.length > 0) {
    console.log('  Price impact:');
    for (const p of result.priceImpact) {
      console.log(`    - ${p.drug} [${p.rxcui}]: lostAll=${p.lostAllGenericNadac} remaining=${p.remainingGenericNadac} before=${JSON.stringify(p.before)} after=${JSON.stringify(p.after)}`);
    }
  }
  if (opts.apply) {
    console.log('  Note: generic availability is computed per request from live rows, so no detector pass needs re-running.');
  } else if (result.rejectedRowsCount > 0) {
    console.log('  Dry-run complete (no changes written). Re-run with --apply to delete rejected rows.');
  }
}

module.exports = { run };
