'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { SettlementRegistry } = require('./settlement.cjs');

function readScenario(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const operations = Array.isArray(parsed) ? parsed : parsed?.operations;
  if (!Array.isArray(operations)) throw new Error(`${path} 应包含操作数组或 { operations: [...] }`);
  return operations;
}

function apply(registry, operation) {
  switch (operation.op) {
    case 'submit':
      return registry.submit(operation);
    case 'receipt':
      return registry.getReceipt(operation.receipt, operation);
    case 'describe':
      return registry.describeClaim(operation.claim, operation);
    case 'window':
      return registry.inspectSharedWindow(operation);
    case 'paid':
      return registry.markPaid(operation.receipt, operation);
    case 'revoke':
      return registry.revoke(operation.receipt, operation);
    case 'correct':
      return registry.correctMapping(operation);
    case 'review':
      return registry.resolveReview(operation.receipt, operation);
    case 'review-correction':
      return registry.resolveCorrection(operation.amendment, operation);
    case 'advance':
      return { at: registry.advanceTo(operation.at) };
    default:
      throw new Error(`未知操作 ${operation.op}`);
  }
}

function run(registry, operations) {
  return operations.map((operation) => {
    try {
      return { op: operation.op, result: apply(registry, operation) };
    } catch (error) {
      return { op: operation.op, error: error.message };
    }
  });
}

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: {
      directory: { type: 'string', default: join(__dirname, 'records') },
      scenario: { type: 'string' },
    } });
    if (values.scenario === undefined) throw new Error('需要 --scenario <文件>');
    const registry = SettlementRegistry.fromDirectory(values.directory);
    console.log(JSON.stringify(run(registry, readScenario(values.scenario)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { run, readScenario, apply };
