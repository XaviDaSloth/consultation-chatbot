from io import BytesIO

import pytest
from pypdf import PdfWriter

from security import (
    RateLimiter,
    TTLCache,
    UploadRejected,
    display_name,
    safe_storage_filename,
    validate_pdf,
)


def make_pdf(pages=1):
    w = PdfWriter()
    for _ in range(pages):
        w.add_blank_page(72, 72)
    buf = BytesIO()
    w.write(buf)
    return buf.getvalue()


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("report.pdf", "report.pdf"),
        ("../../etc/passwd", "passwd.pdf"),
        ("..\\..\\win\\system32.PDF", "system32.pdf"),
        ("my file (1) & más.pdf", "my_file_1_m_s.pdf"),
        ("", "document.pdf"),
        (None, "document.pdf"),
        ("...", "document.pdf"),
    ],
)
def test_safe_storage_filename(raw, expected):
    assert safe_storage_filename(raw) == expected


def test_safe_storage_filename_is_bounded():
    assert len(safe_storage_filename("a" * 500 + ".pdf")) <= 100


def test_display_name_strips_path_and_control_chars():
    assert display_name("../x/\x00Report\n.pdf") == "Report.pdf"
    assert display_name(None) == "document.pdf"


def test_validate_pdf_accepts_valid():
    assert validate_pdf(make_pdf(3), 1_000_000, 10) == 3


@pytest.mark.parametrize(
    "data,status",
    [
        (b"", 422),
        (b"hello, definitely not a pdf", 422),
        (b"%PDF-1.7 but then garbage that cannot parse", 422),
    ],
)
def test_validate_pdf_rejects_bad_files(data, status):
    with pytest.raises(UploadRejected) as exc:
        validate_pdf(data, 1_000_000, 10)
    assert exc.value.status_code == status


def test_validate_pdf_size_and_pages():
    pdf = make_pdf(3)
    with pytest.raises(UploadRejected) as exc:
        validate_pdf(pdf, len(pdf) - 1, 10)
    assert exc.value.status_code == 413
    with pytest.raises(UploadRejected) as exc:
        validate_pdf(pdf, 1_000_000, 2)
    assert exc.value.status_code == 422 and "3 pages" in exc.value.detail


def test_validate_pdf_rejects_encrypted():
    w = PdfWriter()
    w.add_blank_page(72, 72)
    w.encrypt("secret")
    buf = BytesIO()
    w.write(buf)
    with pytest.raises(UploadRejected) as exc:
        validate_pdf(buf.getvalue(), 1_000_000, 10)
    assert "Password" in exc.value.detail


def test_rate_limiter_window():
    rl = RateLimiter()
    assert rl.hit("k", 2, 10, now=0) == 0
    assert rl.hit("k", 2, 10, now=1) == 0
    assert rl.hit("k", 2, 10, now=2) > 0  # blocked, retry-after > 0
    assert rl.hit("other", 2, 10, now=2) == 0  # separate keys are independent
    assert rl.hit("k", 2, 10, now=11) == 0  # first hit has aged out


def test_ttl_cache_expiry():
    c = TTLCache(ttl_seconds=10)
    c.set("a", 1, now=0)
    assert c.get("a", now=5) == 1
    assert c.get("a", now=11) is None
