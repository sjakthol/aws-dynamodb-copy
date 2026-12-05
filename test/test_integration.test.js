import crypto from "crypto";
import fs from "fs";
import path, { dirname } from "path";
import { fileURLToPath } from "url";

import {
  CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStacksCommand,
  waitUntilStackCreateComplete,
} from "@aws-sdk/client-cloudformation";
import hi from "highland";
import { describe, beforeAll, afterEach, afterAll, it, expect, vi } from "vitest";

import ddb from "../lib/ddb.js";

const RUN_ID = Date.now() + "-" + crypto.randomBytes(4).toString("hex");
const StackName = `aws-dynamodb-copy-${RUN_ID}-${crypto.randomBytes(4).toString("hex")}`;
const cfn = new CloudFormationClient({});
const stacks = [];

/**
 * Helper to create test resources with a CloudFormation stack.
 */
async function createTestResources() {
  console.error(`Creating stack ${StackName}`);

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const TemplateBody = fs.readFileSync(path.join(__dirname, "templates", "test-resources.yaml"), {
    encoding: "utf-8",
  });
  const cmd = new CreateStackCommand({
    StackName,
    OnFailure: "DELETE",
    TemplateBody,
    Capabilities: ["CAPABILITY_NAMED_IAM"],
  });
  const stack = await cfn.send(cmd).catch(function (err) {
    if (err.message === "Region is missing") {
      console.error(`Skipping test: ${err.message}`);
      return;
    }
    const skipOnErrors = new Set(["ExpiredToken", "CredentialsError", "AccessDenied"]);
    if (skipOnErrors.has(err.Code)) {
      console.error(`Skipping test: ${err.Code}`);
      return;
    }

    throw err;
  });

  if (!stack) {
    return;
  }

  stacks.push(stack.StackId);
  await waitUntilStackCreateComplete(
    { client: cfn, maxWaitTime: 120, minDelay: 1, maxDelay: 1 },
    { StackName: stack.StackId },
  );
}

describe("integration test", function () {
  vi.setConfig({
    testTimeout: 120000,
    hookTimeout: 120000,
  });
  const origArgv = process.argv;

  const testSourceTable = `${StackName}-SourceTable`;
  const testTargetTable = `${StackName}-TargetTable`;

  beforeAll(async () => {
    await createTestResources();
  });

  afterEach(async () => {
    process.argv = origArgv;
  });

  afterAll(async () => {
    await Promise.all(
      stacks.map(async (stack) => {
        console.error(`Deleting stack ${stack}`);
        await cfn.send(new DeleteStackCommand({ StackName: stack }));
      }),
    );
  });

  it("should copy table contents", async function () {
    if (stacks.length === 0) {
      return;
    }
    await ddb.fillTable(testSourceTable, 10, 10, "pk");

    process.argv = [
      "node",
      "index.js",
      "--source-table",
      testSourceTable,
      "--target-table",
      testTargetTable,
      "--rate",
      "10",
      "--parallelism",
      "20",
    ];
    const index = await import(`../index.js`);
    await index.run();

    const targetItems = await hi(
      ddb.createScanner({
        TableName: testTargetTable,
      }),
    )
      .collect()
      .toPromise(Promise);

    expect(targetItems).to.have.lengthOf(10);
  });

  it("should assume roles if provided", async function () {
    if (stacks.length === 0) {
      return;
    }
    await ddb.fillTable(testSourceTable, 10, 10, "pk");

    const res = await cfn.send(new DescribeStacksCommand({ StackName }));
    const stackDetails = res.Stacks[0];
    const writeRoleArn = stackDetails.Outputs.find(
      (output) => output.OutputKey === "WriteRoleArn",
    ).OutputValue;
    const scanRoleArn = stackDetails.Outputs.find(
      (output) => output.OutputKey === "ScanRoleArn",
    ).OutputValue;

    process.argv = [
      "node",
      "index.js",
      "--source-table",
      testSourceTable,
      "--source-table-role-arn",
      scanRoleArn,
      "--target-table",
      testTargetTable,
      "--target-table-role-arn",
      writeRoleArn,
      "--rate",
      "10",
      "--parallelism",
      "20",
    ];
    const index = await import(`../index.js`);
    await index.run();

    const targetItems = await hi(
      ddb.createScanner({
        TableName: testTargetTable,
      }),
    )
      .collect()
      .toPromise(Promise);

    expect(targetItems).to.have.lengthOf(10);
  });
});
