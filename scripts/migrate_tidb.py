"""Copy a local SQLite database into an empty configured TiDB database."""
import asyncio
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import create_async_engine
from backend.database import Base, engine, init_db

async def migrate():
    if engine.url.get_backend_name() != "mysql":
        raise RuntimeError("Configure TiDB in .env first.")
    source = create_async_engine("sqlite+aiosqlite:///./classvision.db")
    try:
        await init_db()
        async with source.connect() as local, engine.begin() as remote:
            for table in Base.metadata.sorted_tables:
                count = await remote.scalar(select(func.count()).select_from(table))
                if count:
                    raise RuntimeError(f"Target table {table.name} already contains records.")
            for table in Base.metadata.sorted_tables:
                rows = (await local.execute(select(table))).mappings().all()
                if rows:
                    await remote.execute(table.insert(), [dict(row) for row in rows])
                print(f"{table.name}: {len(rows)} rows")
    finally:
        await source.dispose()
        await engine.dispose()

if __name__ == "__main__":
    asyncio.run(migrate())
