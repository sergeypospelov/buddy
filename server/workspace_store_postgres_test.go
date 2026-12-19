package main

import (
	"context"
	"os"
	"testing"
)

func TestPostgresWorkspaceRepository(t *testing.T) {
	databaseURL := os.Getenv("DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set DATABASE_URL to a disposable PostgreSQL database to run repository integration tests")
	}
	ctx := context.Background()
	store, err := OpenPostgresAccountStore(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	account, err := store.FindOrCreateAccount(ctx, "https://workspace.test", "repo-test-"+t.Name(), "workspace@example.test", "Workspace test")
	if err != nil {
		t.Fatal(err)
	}
	workspace := store.Workspace()
	conversation, err := workspace.CreateSavedConversation(ctx, account.ID, "ordered", []NewSavedMessage{
		{Role: "user", Text: "I mentioned a guitar.", AudioKey: "test-object-user-1", AudioType: "audio/webm"},
		{Role: "buddy", Text: "You mentioned a guitar."},
	})
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := workspace.GetSavedConversation(ctx, account.ID, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Messages) != 2 || loaded.Messages[0].Sequence != 1 || loaded.Messages[1].Sequence != 2 || loaded.Messages[0].Role != "user" || loaded.Messages[0].AudioKey != "test-object-user-1" {
		t.Fatalf("ordered conversation was not restored: %+v", loaded.Messages)
	}
	duplicateID, _ := newAccountID()
	if _, err := store.db.ExecContext(ctx, `INSERT INTO buddy_messages(id,conversation_id,owner_id,sequence,role,text) VALUES($1,$2,$3,1,'buddy','duplicate sequence')`, duplicateID, conversation.ID, account.ID); err == nil {
		t.Fatal("database accepted duplicate conversation sequence")
	}
	if _, err := workspace.GetSavedConversation(ctx, "another-owner", conversation.ID); err != errPrivateResourceNotFound {
		t.Fatalf("foreign owner read error=%v", err)
	}
	if err := workspace.SetMemoryEnabled(ctx, account.ID, true); err != nil {
		t.Fatal(err)
	}
	fact, err := workspace.UpsertMemoryFact(ctx, account.ID, "enjoy hiking", "I enjoy hiking", "I enjoy hiking.")
	if err != nil {
		t.Fatal(err)
	}
	state, err := workspace.Memory(ctx, account.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !state.Enabled || len(state.Facts) == 0 || state.Facts[len(state.Facts)-1].ID != fact.ID {
		t.Fatalf("memory fact did not round-trip: %+v", state)
	}
	if _, err := workspace.Memory(ctx, "another-owner"); err != nil {
		t.Fatal(err)
	}
	other, err := workspace.Memory(ctx, "another-owner")
	if err != nil {
		t.Fatal(err)
	}
	if other.Enabled || len(other.Facts) != 0 {
		t.Fatalf("memory crossed account boundary: %+v", other)
	}
	if _, err := workspace.AppendSavedTurn(ctx, account.ID, conversation.ID, "Which instrument did I mention?", "You mentioned a guitar.", "test-object-user-2", "audio/webm", "teacher"); err != nil {
		t.Fatal(err)
	}
	continued, err := workspace.GetSavedConversation(ctx, account.ID, conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(continued.Messages) != 4 || continued.Messages[2].Sequence != 3 || continued.Messages[3].Sequence != 4 {
		t.Fatalf("append order is unstable: %+v", continued.Messages)
	}
	if _, _, err := workspace.SavedAudio(ctx, account.ID, conversation.ID, continued.Messages[2].ID); err != nil {
		t.Fatalf("saved audio reference unavailable: %v", err)
	}
	if _, err := workspace.DeleteSavedConversation(ctx, account.ID, conversation.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := workspace.GetSavedConversation(ctx, account.ID, conversation.ID); err != errPrivateResourceNotFound {
		t.Fatalf("deleted conversation read error=%v", err)
	}
}
