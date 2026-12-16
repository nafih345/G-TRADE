"""Centralised Delete Management: one policy per document type decides whether a record may be
deleted, voided or reversed, what it depends on and what the action will do; every attempt is
written to an append-only audit log. See service.py for the flow and policies.py for the rules.
"""
