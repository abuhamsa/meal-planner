import pytest

from mealplanner import DEFAULT_PEOPLE, create_app
from mealplanner.models import Person, db

AUTH = {"X-authentik-username": "alice", "X-authentik-name": "Alice A."}


@pytest.fixture
def app(tmp_path):
    app = create_app({"SQLALCHEMY_DATABASE_URI": f"sqlite:///{tmp_path / 'test.db'}", "AUTH_MODE": "proxy"})
    with app.app_context():
        db.create_all()
        for position, (name, color) in enumerate(DEFAULT_PEOPLE):
            db.session.add(Person(name=name, color=color, position=position))
        db.session.commit()
    yield app


@pytest.fixture
def client(app):
    c = app.test_client()

    class Authed:
        def __getattr__(self, method):
            def call(*args, **kwargs):
                kwargs.setdefault("headers", AUTH)
                return getattr(c, method)(*args, **kwargs)

            return call

    return Authed()


def people_ids(client):
    return [p["id"] for p in client.get("/api/people").json]


# --- auth -------------------------------------------------------------------


def test_api_rejects_requests_without_proxy_header(app):
    c = app.test_client()
    assert c.get("/api/people").status_code == 401
    assert c.get("/healthz").status_code == 200


def test_me_returns_proxy_user(client):
    res = client.get("/api/me")
    assert res.json["user"] == {"username": "alice", "name": "Alice A.", "email": None}


def test_auth_mode_none_allows_requests(tmp_path):
    app = create_app({"SQLALCHEMY_DATABASE_URI": f"sqlite:///{tmp_path / 'x.db'}", "AUTH_MODE": "none"})
    with app.app_context():
        db.create_all()
    assert app.test_client().get("/api/people").status_code == 200


def test_post_requires_json(client):
    assert client.post("/api/meals", data="name=x").status_code == 415


# --- meals ------------------------------------------------------------------


def test_meal_crud_and_case_insensitive_uniqueness(client):
    res = client.post("/api/meals", json={"name": "  Spaghetti   Bolognese ", "recipe_url": "https://example.com/r"})
    assert res.status_code == 201
    meal = res.json
    assert meal["name"] == "Spaghetti Bolognese"
    assert meal["usage_count"] == 0

    assert client.post("/api/meals", json={"name": "spaghetti bolognese"}).status_code == 409

    res = client.patch(f"/api/meals/{meal['id']}", json={"notes": "Use fresh basil", "favorite": True})
    assert res.json["notes"] == "Use fresh basil"
    assert res.json["favorite"] is True

    assert client.delete(f"/api/meals/{meal['id']}").status_code == 204
    assert client.get(f"/api/meals/{meal['id']}").status_code == 404


def test_meal_rejects_non_http_url(client):
    res = client.post("/api/meals", json={"name": "X", "recipe_url": "javascript:alert(1)"})
    assert res.status_code == 400


def test_meal_search_and_sorting(client):
    p1, p2 = people_ids(client)
    for name in ["Pizza", "Pasta", "Curry"]:
        client.post("/api/meals", json={"name": name})
    client.put("/api/plan", json={"date": "2026-11-09", "slot": "dinner", "person_ids": [p1, p2], "meal_name": "Curry"})
    client.put("/api/plan", json={"date": "2026-11-10", "slot": "dinner", "person_ids": [p1], "meal_name": "Pasta"})

    assert [m["name"] for m in client.get("/api/meals?q=pa").json] == ["Pasta"]
    assert [m["name"] for m in client.get("/api/meals?q=%25").json] == []
    frequent = client.get("/api/meals?sort=frequent").json
    assert [(m["name"], m["usage_count"]) for m in frequent] == [("Curry", 2), ("Pasta", 1), ("Pizza", 0)]
    recent = client.get("/api/meals?sort=recent").json
    assert [m["name"] for m in recent] == ["Pasta", "Curry", "Pizza"]
    assert recent[0]["last_planned"] == "2026-11-10"


# --- plan -------------------------------------------------------------------


def test_assign_meal_reuses_existing_meal(client):
    p1, p2 = people_ids(client)
    meal = client.post("/api/meals", json={"name": "Risotto"}).json

    res = client.put("/api/plan", json={"date": "2026-11-12", "slot": "lunch", "person_ids": [p1, p2], "meal_name": "risotto"})
    assert res.status_code == 200
    assert {e["meal"]["id"] for e in res.json} == {meal["id"]}
    assert len(client.get("/api/meals").json) == 1


def test_assign_creates_meal_and_replaces_entry(client):
    p1, _ = people_ids(client)
    client.put("/api/plan", json={"date": "2026-11-12", "slot": "dinner", "person_ids": [p1], "meal_name": "Tacos"})
    client.put("/api/plan", json={"date": "2026-11-12", "slot": "dinner", "person_ids": [p1], "meal_name": "Sushi"})

    plan = client.get("/api/plan?start=2026-11-12&days=1").json
    assert len(plan) == 1
    assert plan[0]["meal"]["name"] == "Sushi"
    assert {m["name"] for m in client.get("/api/meals").json} == {"Tacos", "Sushi"}


def test_renaming_meal_updates_plan(client):
    p1, _ = people_ids(client)
    entry = client.put("/api/plan", json={"date": "2026-11-12", "slot": "dinner", "person_ids": [p1], "meal_name": "Chili"}).json[0]
    client.patch(f"/api/meals/{entry['meal']['id']}", json={"name": "Chili sin carne"})
    plan = client.get("/api/plan?start=2026-11-09").json
    assert plan[0]["meal"]["name"] == "Chili sin carne"


def test_plan_week_range_and_delete(client):
    p1, _ = people_ids(client)
    for day in ["2026-11-08", "2026-11-09", "2026-11-15", "2026-11-16"]:
        client.put("/api/plan", json={"date": day, "slot": "lunch", "person_ids": [p1], "meal_name": "Soup"})
    plan = client.get("/api/plan?start=2026-11-09&days=7").json
    assert [e["date"] for e in plan] == ["2026-11-09", "2026-11-15"]

    assert client.delete(f"/api/plan/{plan[0]['id']}").status_code == 204
    assert len(client.get("/api/plan?start=2026-11-09").json) == 1


@pytest.mark.parametrize(
    "payload",
    [
        {"date": "nope", "slot": "lunch", "person_ids": [1], "meal_name": "x"},
        {"date": "2026-11-12", "slot": "breakfast", "person_ids": [1], "meal_name": "x"},
        {"date": "2026-11-12", "slot": "lunch", "person_ids": [], "meal_name": "x"},
        {"date": "2026-11-12", "slot": "lunch", "person_ids": [1]},
        {"date": "2026-11-12", "slot": "lunch", "person_ids": [1], "meal_name": "   "},
    ],
)
def test_assign_validation(client, payload):
    assert client.put("/api/plan", json=payload).status_code == 400


def test_assign_unknown_person_or_meal(client):
    assert client.put("/api/plan", json={"date": "2026-11-12", "slot": "lunch", "person_ids": [999], "meal_name": "x"}).status_code == 404
    assert client.put("/api/plan", json={"date": "2026-11-12", "slot": "lunch", "person_ids": [1], "meal_id": 999}).status_code == 404


def test_delete_used_meal_requires_force(client):
    p1, _ = people_ids(client)
    entry = client.put("/api/plan", json={"date": "2026-11-12", "slot": "lunch", "person_ids": [p1], "meal_name": "Toast"}).json[0]
    meal_id = entry["meal"]["id"]
    res = client.delete(f"/api/meals/{meal_id}")
    assert res.status_code == 409
    assert res.json["usage_count"] == 1
    assert client.delete(f"/api/meals/{meal_id}?force=true").status_code == 204
    assert client.get("/api/plan?start=2026-11-12&days=1").json == []


# --- people -----------------------------------------------------------------


def test_people_crud(client):
    res = client.post("/api/people", json={"name": "Kid", "color": "#22C55E"})
    assert res.status_code == 201
    assert res.json["color"] == "#22c55e"
    assert res.json["position"] == 2
    assert client.post("/api/people", json={"name": "X", "color": "red"}).status_code == 400

    pid = res.json["id"]
    assert client.patch(f"/api/people/{pid}", json={"name": "Lena"}).json["name"] == "Lena"
    assert len(client.get("/api/people").json) == 3
    assert client.delete(f"/api/people/{pid}").status_code == 204


def test_delete_person_with_entries_requires_force_and_keeps_one(client):
    p1, p2 = people_ids(client)
    client.put("/api/plan", json={"date": "2026-11-12", "slot": "lunch", "person_ids": [p2], "meal_name": "Wrap"})
    assert client.delete(f"/api/people/{p2}").status_code == 409
    assert client.delete(f"/api/people/{p2}?force=true").status_code == 204
    assert client.get("/api/plan?start=2026-11-12&days=1").json == []
    assert client.delete(f"/api/people/{p1}").status_code == 409


# --- kids & leftovers -------------------------------------------------------


def test_kid_follow_validation(client):
    p1, p2 = people_ids(client)
    kid = client.post("/api/people", json={"name": "Mia", "follows_person_id": p1}).json
    assert kid["follows_person_id"] == p1

    # No chains, no self-follow, and someone who is followed can't become a follower.
    assert client.post("/api/people", json={"name": "X", "follows_person_id": kid["id"]}).status_code == 400
    assert client.patch(f"/api/people/{p2}", json={"follows_person_id": p2}).status_code == 400
    assert client.patch(f"/api/people/{p1}", json={"follows_person_id": p2}).status_code == 400
    assert client.patch(f"/api/people/{kid['id']}", json={"follows_person_id": 999}).status_code == 404

    assert client.patch(f"/api/people/{kid['id']}", json={"follows_person_id": None}).json["follows_person_id"] is None


def test_deleting_followed_person_unlinks_kid(client):
    _, p2 = people_ids(client)
    kid = client.post("/api/people", json={"name": "Mia", "follows_person_id": p2}).json
    assert client.delete(f"/api/people/{p2}").status_code == 204
    people = {p["id"]: p for p in client.get("/api/people").json}
    assert people[kid["id"]]["follows_person_id"] is None


def test_leftovers_flag_and_stats(client):
    p1, p2 = people_ids(client)
    entry = client.put("/api/plan", json={"date": "2026-11-09", "slot": "dinner", "person_ids": [p1, p2], "meal_name": "Lasagne"}).json[0]
    meal_id = entry["meal"]["id"]
    res = client.put("/api/plan", json={"date": "2026-11-10", "slot": "lunch", "person_ids": [p1], "meal_id": meal_id, "leftovers": True})
    assert res.json[0]["leftovers"] is True

    meal = client.get(f"/api/meals/{meal_id}").json
    assert meal["usage_count"] == 2  # leftovers don't count
    assert meal["last_planned"] == "2026-11-09"

    # Assigning a normal meal resets the flag.
    res = client.put("/api/plan", json={"date": "2026-11-10", "slot": "lunch", "person_ids": [p1], "meal_id": meal_id})
    assert res.json[0]["leftovers"] is False
    assert client.put("/api/plan", json={"date": "2026-11-10", "slot": "lunch", "person_ids": [p1], "meal_id": meal_id, "leftovers": "yes"}).status_code == 400


def test_previous_meal_for_leftovers(client):
    p1, p2 = people_ids(client)
    client.put("/api/plan", json={"date": "2026-11-09", "slot": "lunch", "person_ids": [p1], "meal_name": "Soup"})
    client.put("/api/plan", json={"date": "2026-11-09", "slot": "dinner", "person_ids": [p1], "meal_name": "Curry"})
    client.put("/api/plan", json={"date": "2026-11-10", "slot": "dinner", "person_ids": [p2], "meal_name": "Other person"})

    def prev(day, slot, ids):
        return client.get(f"/api/plan/previous?date={day}&slot={slot}&person_ids={','.join(map(str, ids))}").json

    # Dinner comes after lunch on the same day.
    assert prev("2026-11-10", "lunch", [p1])["meal"]["name"] == "Curry"
    assert prev("2026-11-09", "dinner", [p1])["meal"]["name"] == "Soup"
    assert prev("2026-11-09", "lunch", [p1])["meal"] is None
    # Only the given people count.
    assert prev("2026-11-11", "lunch", [p1])["meal"]["name"] == "Curry"
    assert prev("2026-11-11", "lunch", [p1, p2])["meal"]["name"] == "Other person"
    # Only looks back a week.
    assert prev("2026-11-20", "lunch", [p1])["meal"] is None
    assert client.get("/api/plan/previous?date=2026-11-10&slot=lunch").status_code == 400


# --- migrations -------------------------------------------------------------


def test_migrations_keep_existing_data(tmp_path):
    """SQLite rebuilds tables during migrations; that must never cascade-delete plan entries."""
    import sqlite3
    from pathlib import Path

    from flask_migrate import downgrade, upgrade

    db_file = tmp_path / "m.db"
    app = create_app({"SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}", "AUTH_MODE": "none"})
    migrations = str(Path(__file__).resolve().parent.parent / "migrations")
    with app.app_context():
        upgrade(directory=migrations, revision="abce87011c71")
        con = sqlite3.connect(db_file)
        con.execute("insert into person(name,color,position,created_at) values('A','#000000',0,'2026-01-01')")
        con.execute("insert into meal(name,name_key,favorite,created_at) values('Pasta','pasta',0,'2026-01-01')")
        con.execute("insert into plan_entry(date,slot,person_id,meal_id) values('2026-11-12','lunch',1,1)")
        con.commit()
        con.close()

        upgrade(directory=migrations)
        assert sqlite3.connect(db_file).execute("select count(*) from plan_entry").fetchone()[0] == 1
        downgrade(directory=migrations, revision="abce87011c71")
        assert sqlite3.connect(db_file).execute("select count(*) from plan_entry").fetchone()[0] == 1


# --- eating out -------------------------------------------------------------


def test_eating_out_entry(client):
    p1, p2 = people_ids(client)
    res = client.put(
        "/api/plan",
        json={"date": "2026-11-12", "slot": "dinner", "person_ids": [p1, p2], "eating_out": True, "note": "  Restaurant Traube "},
    )
    assert res.status_code == 200
    assert [(e["eating_out"], e["note"], e["meal"]) for e in res.json] == [(True, "Restaurant Traube", None)] * 2
    assert client.get("/api/meals").json == []  # no meal is created

    # Switching to a real meal clears eating out and the note.
    res = client.put("/api/plan", json={"date": "2026-11-12", "slot": "dinner", "person_ids": [p1], "meal_name": "Soup"})
    mine = next(e for e in res.json if e["person_id"] == p1)
    assert (mine["eating_out"], mine["note"], mine["meal"]["name"]) == (False, None, "Soup")


def test_eating_out_without_note_and_validation(client):
    p1, _ = people_ids(client)
    base = {"date": "2026-11-12", "slot": "lunch", "person_ids": [p1]}
    assert client.put("/api/plan", json={**base, "eating_out": True}).json[0]["note"] is None
    assert client.put("/api/plan", json={**base, "eating_out": True, "meal_name": "X"}).status_code == 400
    assert client.put("/api/plan", json={**base, "eating_out": True, "leftovers": True}).status_code == 400
    assert client.put("/api/plan", json={**base, "eating_out": "yes"}).status_code == 400
    assert client.put("/api/plan", json={**base, "eating_out": True, "note": "x" * 101}).status_code == 400


def test_eating_out_is_not_counted_and_not_leftovers(client):
    p1, _ = people_ids(client)
    meal = client.put("/api/plan", json={"date": "2026-11-10", "slot": "dinner", "person_ids": [p1], "meal_name": "Curry"}).json[0]["meal"]
    client.put("/api/plan", json={"date": "2026-11-11", "slot": "dinner", "person_ids": [p1], "eating_out": True})

    assert client.get(f"/api/meals/{meal['id']}").json["usage_count"] == 1
    prev = client.get(f"/api/plan/previous?date=2026-11-12&slot=lunch&person_ids={p1}").json
    assert prev["meal"]["name"] == "Curry"  # skips the restaurant visit


def test_db_rejects_entry_without_meal_unless_eating_out(app):
    import sqlalchemy
    from datetime import date

    from mealplanner.models import PlanEntry

    with app.app_context():
        db.session.add(PlanEntry(date=date(2026, 11, 12), slot="lunch", person_id=1, meal_id=None))
        with pytest.raises(sqlalchemy.exc.IntegrityError):
            db.session.commit()


# --- temporary meals --------------------------------------------------------


def test_temporary_meal_entry(client):
    p1, p2 = people_ids(client)
    base = {"date": "2026-11-12", "slot": "dinner", "person_ids": [p1, p2]}
    res = client.put("/api/plan", json={**base, "temporary_meal": "  Pizza vom Kurier "})
    assert res.status_code == 200
    assert [(e["temporary"], e["eating_out"], e["note"], e["meal"]) for e in res.json] == [
        (True, False, "Pizza vom Kurier", None)
    ] * 2
    assert client.get("/api/meals").json == []  # not added to the library

    # Switching to a real meal clears the temporary one.
    res = client.put("/api/plan", json={**base, "person_ids": [p1], "meal_name": "Soup"})
    mine = next(e for e in res.json if e["person_id"] == p1)
    assert (mine["temporary"], mine["note"], mine["meal"]["name"]) == (False, None, "Soup")

    # A temporary meal can be eaten up as leftovers, too.
    prev = client.get(f"/api/plan/previous?date=2026-11-13&slot=lunch&person_ids={p2}").json
    assert prev == {"meal": None, "temporary_meal": "Pizza vom Kurier", "date": "2026-11-12", "slot": "dinner"}
    res = client.put(
        "/api/plan",
        json={"date": "2026-11-13", "slot": "lunch", "person_ids": [p2], "temporary_meal": "Pizza vom Kurier", "leftovers": True},
    )
    assert [(e["temporary"], e["leftovers"], e["note"]) for e in res.json] == [(True, True, "Pizza vom Kurier")]
    prev = client.get(f"/api/plan/previous?date=2026-11-13&slot=lunch&person_ids={p1}").json
    assert (prev["meal"]["name"], prev["temporary_meal"]) == ("Soup", None)


def test_temporary_meal_validation(client):
    p1, _ = people_ids(client)
    base = {"date": "2026-11-12", "slot": "lunch", "person_ids": [p1]}
    assert client.put("/api/plan", json={**base, "temporary_meal": "  "}).status_code == 400
    assert client.put("/api/plan", json={**base, "temporary_meal": 3}).status_code == 400
    assert client.put("/api/plan", json={**base, "temporary_meal": "x" * 101}).status_code == 400
    assert client.put("/api/plan", json={**base, "temporary_meal": "X", "meal_name": "Y"}).status_code == 400
    assert client.put("/api/plan", json={**base, "temporary_meal": "X", "eating_out": True}).status_code == 400


def test_db_rejects_temporary_meal_without_text(app):
    import sqlalchemy
    from datetime import date

    from mealplanner.models import PlanEntry

    with app.app_context():
        db.session.add(PlanEntry(date=date(2026, 11, 12), slot="lunch", person_id=1, meal_id=None, note=None))
        with pytest.raises(sqlalchemy.exc.IntegrityError):
            db.session.commit()


# --- guests -----------------------------------------------------------------


def test_guests_flag(client):
    base = {"date": "2026-11-14", "slot": "dinner"}
    res = client.put("/api/plan/slots", json={**base, "guests": True, "guests_note": "  Müllers "})
    assert res.json == {**base, "guests": True, "guests_note": "Müllers"}
    client.put("/api/plan/slots", json={"date": "2026-11-20", "slot": "lunch", "guests": True})

    week = client.get("/api/plan/slots?start=2026-11-09").json
    assert week == [{**base, "guests": True, "guests_note": "Müllers"}]

    # Turning it off removes the slot details, note included.
    assert client.put("/api/plan/slots", json={**base, "guests": False, "guests_note": "x"}).json["guests_note"] is None
    assert client.get("/api/plan/slots?start=2026-11-09").json == []


def test_guests_validation(client):
    base = {"date": "2026-11-14", "slot": "dinner"}
    assert client.put("/api/plan/slots", json={**base, "guests": "yes"}).status_code == 400
    assert client.put("/api/plan/slots", json={**base}).status_code == 400
    assert client.put("/api/plan/slots", json={**base, "slot": "brunch", "guests": True}).status_code == 400
    assert client.put("/api/plan/slots", json={**base, "guests": True, "guests_note": "x" * 101}).status_code == 400
    assert client.get("/api/plan/slots?start=nope").status_code == 400
