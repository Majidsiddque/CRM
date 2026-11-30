import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import pg from 'pg';

interface RdsMasterSecret {
  username: string;
  password: string;
  host: string;
  port?: number;
  dbname?: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const region = required('AWS_REGION');
  const masterSecretArn = required('RDS_MASTER_SECRET_ARN');
  const appUrlSecretArn = required('DATABASE_URL_SECRET_ARN');
  const dbHost = required('DB_HOST');
  const caPath = process.env.RDS_CA_CERT_PATH ?? '/app/rds-global-bundle.pem';
  const secrets = new SecretsManagerClient({ region });
  const masterResult = await secrets.send(new GetSecretValueCommand({ SecretId: masterSecretArn }));
  if (!masterResult.SecretString) throw new Error('RDS master secret has no string value');
  const master = JSON.parse(masterResult.SecretString) as RdsMasterSecret;
  const connection = new pg.Client({
    host: dbHost,
    port: master.port ?? 5432,
    database: master.dbname ?? 'postgres',
    user: master.username,
    password: master.password,
    ssl: { ca: await readFile(caPath, 'utf8'), rejectUnauthorized: true },
  });

  await connection.connect();
  try {
    const schema = await readFile('/app/db/schema.sql', 'utf8');
    await connection.query(schema);

    const appSecret = await secrets.send(new DescribeSecretCommand({ SecretId: appUrlSecretArn }));
    const hasAppUrl = Object.values(appSecret.VersionIdsToStages ?? {}).some((stages) => stages.includes('AWSCURRENT'));
    if (!hasAppUrl) {
      // A generated password avoids storing a database credential in Terraform,
      // the image, or logs. The migration task writes the URL to Secrets Manager
      // once; later schema runs leave the existing app credential unchanged.
      const password = randomBytes(48).toString('base64url');
      await connection.query(`ALTER ROLE app_user PASSWORD '${password}'`);
      const appUrl = new URL(`postgresql://${dbHost}:${master.port ?? 5432}/${master.dbname ?? 'postgres'}`);
      appUrl.username = 'app_user';
      appUrl.password = password;
      await secrets.send(new PutSecretValueCommand({ SecretId: appUrlSecretArn, SecretString: appUrl.toString() }));
    }
    console.log('Staging schema applied; generated app database URL stored in Secrets Manager.');
  } finally {
    await connection.end();
  }
}

main().catch((error: unknown) => {
  console.error('Staging database migration failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
