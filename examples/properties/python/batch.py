from typing import TypedDict


class Row(TypedDict):
    id: str


def unique_ids(rows: list[Row]) -> bool:
    return len({row['id'] for row in rows}) == len(rows)


def deliver(rows: list[Row]) -> list[Row]:
    if unique_ids(rows):
        return rows
    return []


def table_values(rows: list[Row]) -> list[Row]:
    return list({row['id']: row for row in rows}.values())


def inc(value: int) -> int:
    return value + 1
