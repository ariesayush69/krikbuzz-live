import { execSync } from 'node:child_process';
export default function setup() {
  const env = { ...process.env, DATABASE_URL: 'file:./test.db' };
  execSync('npx prisma generate --schema prisma/schema.sqlite.prisma', { stdio: 'inherit', env });
  execSync('npx prisma db push --schema prisma/schema.sqlite.prisma --accept-data-loss', { stdio: 'inherit', env });
}
