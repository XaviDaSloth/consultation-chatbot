from typing import List, Optional

from pydantic import BaseModel


class CitationEvidence(BaseModel):
    extracted_specific_citation: str
    chunk_id: str
    page_no: int
    doc_name: Optional[str] = None
    document_id: Optional[str] = None


class AIResponse(BaseModel):
    direct_answer: str
    supporting_and_evidence: List[CitationEvidence]
