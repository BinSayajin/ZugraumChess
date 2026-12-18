import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export function localDb () {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../drizzle/0000_rooms.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../drizzle/0001_shared_analysis.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../drizzle/0002_optional_analysis_pause.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../drizzle/0003_lobby_rematches.sql', import.meta.url), 'utf8'))
  return {
    prepare (sql) {
      const statement = db.prepare(sql)
      return {
        bind (...values) {
          return {
            first: async () => statement.get(...values),
            all: async () => ({ results: statement.all(...values) }),
            run: async () => ({ meta: statement.run(...values) }),
          }
        },
      }
    },
  }
}
