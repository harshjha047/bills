// Runs once, when the mongo-data volume is first created. Creates the API's user, limited to its own
// database: readWrite for data, dbAdmin so it can keep the collection validator and indexes up to date.
db.getSiblingDB(process.env.MONGO_DB).createUser({
  user: process.env.MONGO_APP_USER,
  pwd: process.env.MONGO_APP_PASSWORD,
  roles: [
    { role: "readWrite", db: process.env.MONGO_DB },
    { role: "dbAdmin", db: process.env.MONGO_DB },
  ],
});
