export interface ServerConfig {
  databaseUrl: string;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const databaseUrl = env['DATABASE_URL'];
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required (see .env.example)');
  }
  return { databaseUrl, port: Number.parseInt(env['PORT'] ?? '3000', 10) };
}
