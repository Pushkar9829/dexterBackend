// One-time rs.initiate for the local dev mongod (idempotent). Usage: node scripts/init-replset.mjs [port]
import { MongoClient } from 'mongodb'

const port = Number(process.argv[2] ?? 27081)
const client = new MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 10_000 })
await client.connect()
const admin = client.db('admin')
try {
  const status = await admin.command({ replSetGetStatus: 1 })
  console.log(`Replica set "${status.set}" already initiated (${status.members.length} member).`)
} catch (err) {
  if (err.codeName === 'NotYetInitialized' || /no replset config/i.test(err.message)) {
    await admin.command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: `127.0.0.1:${port}` }] } })
    console.log('Replica set rs0 initiated.')
  } else throw err
}
for (let i = 0; i < 40; i++) {
  const hello = await admin.command({ hello: 1 })
  if (hello.isWritablePrimary) {
    console.log('Primary is ready.')
    break
  }
  await new Promise((r) => setTimeout(r, 500))
}
await client.close()
