import { execSync } from 'node:child_process';
const url = process.env.DATABASE_URL || '';
const provider = process.env.DB_PROVIDER || (url.startsWith('postgres') ? 'postgresql' : 'sqlite');
const schema = provider === 'postgresql' ? 'prisma/schema.prisma' : 'prisma/schema.sqlite.prisma';
console.log(`Generating Prisma client from ${schema} (${provider})`);
execSync(`npx prisma generate --schema ${schema}`, { stdio:'inherit' });
