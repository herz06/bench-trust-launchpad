ALTER TABLE "connections" DROP CONSTRAINT "connections_user_a_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "connections" DROP CONSTRAINT "connections_user_b_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_user_a_id_users_id_fk" FOREIGN KEY ("user_a_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_user_b_id_users_id_fk" FOREIGN KEY ("user_b_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Connections are permanent (docs/connections-and-approvals.md, Storage rule 3): no row is
-- ever changed or removed, and members are anonymized, never deleted.
CREATE FUNCTION "public"."reject_permanent_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'rows in % are permanent: % is not allowed', TG_TABLE_NAME, TG_OP
		USING ERRCODE = 'restrict_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "connections_permanent" BEFORE UPDATE OR DELETE ON "connections" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
CREATE TRIGGER "connections_no_truncate" BEFORE TRUNCATE ON "connections" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
-- Invites are permanent too: no withdraw and no ignore. The only changes are accepting an
-- invite (pending or ignored to accepted) and bringing back an invite that was ignored
-- before invites became permanent (ignored to pending), as phase 1's code does.
CREATE FUNCTION "public"."check_connection_request_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.from_user_id, NEW.to_x_user_id, NEW.to_x_handle, NEW.to_x_name, NEW.to_x_avatar_url, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.from_user_id, OLD.to_x_user_id, OLD.to_x_handle, OLD.to_x_name, OLD.to_x_avatar_url, OLD.created_at) THEN
		RAISE EXCEPTION 'invites are permanent: only the status of an invite can change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.status = OLD.status THEN
		IF NEW.responded_at IS DISTINCT FROM OLD.responded_at THEN
			RAISE EXCEPTION 'invites are permanent: responded_at only changes with the status'
				USING ERRCODE = 'restrict_violation';
		END IF;
		RETURN NEW;
	END IF;
	IF (OLD.status = 'pending' AND NEW.status = 'accepted')
		OR (OLD.status = 'ignored' AND NEW.status IN ('pending', 'accepted')) THEN
		RETURN NEW;
	END IF;
	RAISE EXCEPTION 'invites are permanent: % to % is not allowed', OLD.status, NEW.status
		USING ERRCODE = 'restrict_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "connection_requests_permanent" BEFORE UPDATE ON "connection_requests" FOR EACH ROW EXECUTE FUNCTION "public"."check_connection_request_change"();--> statement-breakpoint
CREATE TRIGGER "connection_requests_no_delete" BEFORE DELETE ON "connection_requests" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
CREATE TRIGGER "connection_requests_no_truncate" BEFORE TRUNCATE ON "connection_requests" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"();
